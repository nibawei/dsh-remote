/**
 * Live checks against a *deployed* edge Worker.
 *
 * The unit suite cannot cover this half: what matters here is the real origin,
 * real WebCrypto and the real relay object. These checks assert the gate is
 * shut and the link endpoint refuses strangers, which is what has to hold
 * before the Worker is safe to hand out.
 *
 * Run: node test/smoke.mjs https://dsh.example.com <register-secret>
 */

const [, , baseArg, secret] = process.argv;
if (baseArg === undefined) {
  console.error('usage: node test/smoke.mjs <worker-url> <register-secret>');
  process.exit(2);
}
const base = baseArg.replace(/\/+$/u, '');
const token = secret ?? '';

let passed = 0;
let failed = 0;
const check = (name, condition, detail) => {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`);
  }
};

/**
 * Retry a request.
 *
 * This runs against a real edge from a real network. Cloudflare's anycast
 * addresses are intermittently unreachable from some of them, so a single
 * connect timeout says nothing about the Worker.
 */
async function attempt(run, tries = 5) {
  let last;
  for (let index = 0; index < tries; index += 1) {
    try {
      return await run();
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 700 * (index + 1)));
    }
  }
  throw last;
}

const send = (path, init = {}) => attempt(() => fetch(base + path, { redirect: 'manual', ...init }));
const get = (path, headers = {}) => send(path, { headers });
const bearer = token === '' ? {} : { authorization: `Bearer ${token}` };
const form = (fields) => ({ method: 'POST', body: new URLSearchParams(fields) });

// ── liveness ────────────────────────────────────────────────────────────────
const health = await get('/__health');
check('health answers 200', health.status === 200, `HTTP ${health.status}`);
check('health names the service', (await health.json()).service === 'dsh-remote-worker');

// ── the gate is shut ────────────────────────────────────────────────────────
const root = await get('/');
const rootHtml = await root.text();
check('the root is not served without a session', root.status === 401, `HTTP ${root.status}`);
check('the root returns the sign-in form, not the GUI',
  rootHtml.includes('name="password"') && rootHtml.includes('name="account"'));
check('the sign-in page is not cacheable',
  String(root.headers.get('cache-control')).includes('no-store'));
// A 401 may clear a dead cookie, but it must never hand out a live session.
const anonCookie = root.headers.get('set-cookie') ?? '';
const handsOutLiveSession = /session=[^;\s]/u.test(anonCookie) && !/Max-Age=0/u.test(anonCookie);
check('no live session cookie is handed out unauthenticated', !handsOutLiveSession, anonCookie);

const deep = await get('/some/deep/link?x=1');
check('a deep link keeps its destination', (await deep.text()).includes('value="/some/deep/link?x=1"'));

// ── the password is actually checked ────────────────────────────────────────
const wrongUser = await send('/__login', form({ account: 'not-dsh', password: 'whatever' }));
check('a wrong username is refused', wrongUser.status === 401, `HTTP ${wrongUser.status}`);
check('a wrong username mints no cookie', wrongUser.headers.get('set-cookie') === null);

const wrongPass = await send('/__login', form({ account: 'dsh', password: 'definitely-not-the-password' }));
check('a wrong password is refused', wrongPass.status === 401, `HTTP ${wrongPass.status}`);
check('a wrong password mints no cookie', wrongPass.headers.get('set-cookie') === null);
check('the failure is explained on the page', (await wrongPass.text()).includes('不对'));

// ── the link endpoint ───────────────────────────────────────────────────────
const linkOpen = await get('/__link');
check('/__link refuses a caller without the secret', linkOpen.status === 401, `HTTP ${linkOpen.status}`);
const linkBad = await get('/__link?k=not-the-secret');
check('/__link refuses a wrong secret', linkBad.status === 401, `HTTP ${linkBad.status}`);

// ── status ──────────────────────────────────────────────────────────────────
const statusOpen = await get('/__status');
check('/__status needs the register secret', statusOpen.status === 401, `HTTP ${statusOpen.status}`);

const statusAuthed = await get('/__status', bearer);
check('/__status answers with the secret', statusAuthed.status === 200, `HTTP ${statusAuthed.status}`);
if (statusAuthed.status === 200) {
  const body = await statusAuthed.json();
  check('it reports whether the gateway is online', typeof body.online === 'boolean');
  check('it reports when the gateway was last seen', typeof body.lastSeen === 'number');
  // The access key itself must never come back, only whether one is held.
  check('it never echoes the access key',
    body.accessKey === undefined && body.hasAccessKey !== undefined,
    JSON.stringify(body));
}

// ── the status page ─────────────────────────────────────────────────────────
// It exists for the case where the app will not load, which makes it tempting to
// hand out freely — but "is the machine up right now?" is exactly the reading the
// password protects. Both forms must stay behind the session.
const humanStatus = await get('/status');
const humanStatusBody = await humanStatus.text();
check('the status page needs a session', humanStatus.status === 401, `HTTP ${humanStatus.status}`);
check('and hands back the sign-in form instead', humanStatusBody.includes('name="password"'));
check('and never a link reading', !humanStatusBody.includes('status-rows'), 'status facts leaked anonymously');
const statusJson = await get('/status?format=json');
check('its JSON form is gated too', statusJson.status === 401, `HTTP ${statusJson.status}`);

// ── the pairing gate ────────────────────────────────────────────────────────
// The six digits are ~20 bits. They are only safe because the page that shows
// them sits behind the password, so an unauthenticated request must never reach
// it and must never carry a code back.
const pairAnon = await get('/__pair');
const pairBody = await pairAnon.text();
check('the pairing page needs a session', pairAnon.status === 401, `HTTP ${pairAnon.status}`);
check('and hands back the sign-in form instead', pairBody.includes('name="password"'));
check('and never a pairing code', !pairBody.includes('需要配对'), 'pairing page leaked to an anonymous caller');

// ── session expiry must be legible to the GUI ───────────────────────────────
// An expired session on an API path has to answer in JSON. If it answered with
// the sign-in HTML, every RPC caller would report a parse error instead of
// "please sign in again".
const apiExpired = await get('/api/anything');
check('an unauthenticated API call is refused', apiExpired.status === 401, `HTTP ${apiExpired.status}`);
check('and it answers with JSON, not the sign-in page',
  String(apiExpired.headers.get('content-type')).includes('application/json'));
if (apiExpired.status === 401) {
  const body = await apiExpired.json().catch(() => ({}));
  check('and it says why', body.reason === 'session-expired', JSON.stringify(body));
}

// ── signing out is reachable ────────────────────────────────────────────────
const logoutPage = await get('/__logout');
const logoutHtml = await logoutPage.text();
check('sign-out has a reachable page', logoutPage.status === 200, `HTTP ${logoutPage.status}`);
check('it acts only on POST, not on GET',
  logoutHtml.includes('method="post"') && logoutHtml.includes('action="/__logout"'));

const logoutPost = await send('/__logout', { method: 'POST' });
check('signing out redirects to the form', logoutPost.status === 303, `HTTP ${logoutPost.status}`);
check('and lands on the login page', logoutPost.headers.get('location') === '/__login',
  String(logoutPost.headers.get('location')));
check('and clears the cookie', /Max-Age=0/u.test(logoutPost.headers.get('set-cookie') ?? ''));

// ── open redirect ───────────────────────────────────────────────────────────
const hostile = await send('/__login', form({ account: 'dsh', password: 'x', next: 'https://evil.example/' }));
check('an off-site next is not carried into the form',
  !(await hostile.text()).includes('evil.example'), 'open redirect reachable');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
