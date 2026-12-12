const config = window.CARE_RELAY_CONFIG;
const SESSION_KEY = "carerelay.local.session.v1";
const REQUEST_TIMEOUT_MS = 20_000;

export class ApiError extends Error {
  constructor(message, status = 0, code = "network-error") {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

function readSession() {
  try {
    return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
  } catch {
    return null;
  }
}

let session = readSession();
let refreshInFlight = null;
let sessionRevision = 0;
let accountVersion = 0;

async function fetchJson(url, options, { timeoutMessage, networkMessage }) {
  const controller = new AbortController();
  let timedOut = false;
  const timeout = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    let result = {};
    try {
      result = await response.json();
    } catch (error) {
      if (timedOut) throw error;
    }
    return { response, result };
  } catch (error) {
    if (timedOut || error?.name === "AbortError") {
      throw new ApiError(timeoutMessage, 0, "timeout");
    }
    throw new ApiError(networkMessage);
  } finally {
    window.clearTimeout(timeout);
  }
}

function saveSession(next) {
  sessionRevision += 1;
  session = next;
  if (next) sessionStorage.setItem(SESSION_KEY, JSON.stringify(next));
  else sessionStorage.removeItem(SESSION_KEY);
}

export function hasSession() {
  return Boolean(session?.idToken);
}

export async function signIn(email, password) {
  const attempt = ++accountVersion;
  const { response, result } = await fetchJson(`${config.authBaseUrl}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(config.authApiKey)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: email.trim(), password, returnSecureToken: true }),
  }, {
    timeoutMessage: "Sign-in took too long. Check that the Firebase Auth emulator is running, then try again.",
    networkMessage: "Could not reach sign-in. Check that the Firebase Auth emulator is running.",
  });
  if (!response.ok) {
    const code = result?.error?.message || "SIGN_IN_FAILED";
    const message = /INVALID_PASSWORD|INVALID_LOGIN_CREDENTIALS/.test(code)
      ? "That email and password do not match. Check them and try again."
      : /EMAIL_NOT_FOUND|USER_NOT_FOUND/.test(code)
        ? "We could not find that demo account. Check the email or choose a demo account below."
        : /TOO_MANY_ATTEMPTS/.test(code)
          ? "Sign-in is temporarily paused after several attempts. Wait a moment, then try again."
          : "Sign-in could not be completed. Check your details and try again.";
    throw new ApiError(message, response.status, code);
  }
  if (!result.idToken || !result.refreshToken) throw new ApiError("Sign-in succeeded without a session token. Please try again.", 502, "invalid-session");
  if (attempt !== accountVersion) throw new ApiError("This sign-in attempt was replaced. Please try again.", 409, "stale-session");
  saveSession({
    idToken: result.idToken,
    refreshToken: result.refreshToken,
    expiresAt: Date.now() + Number(result.expiresIn || 3600) * 1000,
  });
}

export function signOut() {
  accountVersion += 1;
  saveSession(null);
}

async function refreshSession() {
  if (!session?.refreshToken) {
    signOut();
    return false;
  }
  const revision = sessionRevision;
  if (refreshInFlight?.revision === revision) return refreshInFlight.promise;
  const refreshToken = session.refreshToken;
  let pending;
  pending = (async () => {
    try {
      const { response, result } = await fetchJson(`${config.authBaseUrl}/securetoken.googleapis.com/v1/token?key=${encodeURIComponent(config.authApiKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
      }, {
        timeoutMessage: "Session refresh took too long. Check that the Firebase Auth emulator is running, then sign in again.",
        networkMessage: "Could not refresh your session. Check that the Firebase Auth emulator is running.",
      });
      if (sessionRevision !== revision) return Boolean(session?.idToken && session.expiresAt > Date.now());
      if (!response.ok || !result.id_token) throw new Error("token refresh failed");
      saveSession({
        idToken: result.id_token,
        refreshToken: result.refresh_token || refreshToken,
        expiresAt: Date.now() + Number(result.expires_in || 3600) * 1000,
      });
      return true;
    } catch {
      if (sessionRevision === revision) signOut();
      return false;
    } finally {
      if (refreshInFlight?.promise === pending) refreshInFlight = null;
    }
  })();
  refreshInFlight = { revision, promise: pending };
  return pending;
}

export async function api(path, options = {}) {
  const { method = "GET", body, headers = {}, auth = true, retryAuth = true } = options;
  const version = accountVersion;
  const assertCurrentAccount = () => {
    if (auth && version !== accountVersion && session) throw new ApiError("The active account changed. Please retry in the current workspace.", 409, "stale-session");
  };
  if (auth && session?.expiresAt && session.expiresAt < Date.now() + 30_000 && !await refreshSession()) {
    assertCurrentAccount();
    window.dispatchEvent(new Event("carerelay:session-expired"));
    throw new ApiError("Your sign-in has expired. Please sign in again.", 401, "unauthenticated");
  }
  assertCurrentAccount();
  const requestHeaders = { Accept: "application/json", ...headers };
  if (auth && session?.idToken) requestHeaders.Authorization = `Bearer ${session.idToken}`;
  if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
  const { response, result } = await fetchJson(`${config.apiBaseUrl}${path}`, {
    method,
    headers: requestHeaders,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, {
    timeoutMessage: "CareRelay did not respond within 20 seconds. Confirm the Firebase emulators are running, then retry.",
    networkMessage: "Could not reach CareRelay. Make sure the Firebase emulators are running, then retry.",
  });
  assertCurrentAccount();
  if (response.status === 401 && auth && retryAuth && await refreshSession()) {
    assertCurrentAccount();
    return api(path, { ...options, retryAuth: false });
  }
  assertCurrentAccount();
  if (response.status === 401 && auth) {
    signOut();
    window.dispatchEvent(new Event("carerelay:session-expired"));
    throw new ApiError("Your sign-in has expired. Please sign in again.", 401, "unauthenticated");
  }
  if (response.status === 204) return null;
  if (!response.ok) {
    const code = result?.error?.code || "request-failed";
    const message = result?.error?.message || "That request could not be completed.";
    throw new ApiError(message, response.status, code);
  }
  return result;
}

export function apiBase() {
  return config.apiBaseUrl;
}

export function isLocalEmulator() {
  return Boolean(config.emulator);
}
