// Borrow the vendor's pre-session auth lifetime; no ACP transport lives here.
import { AgentError } from './errors.js';
import { cleanAgentDiagnostic } from './diagnostics.js';

const failed = error => error instanceof AgentError ? error
  : new AgentError('auth-command-failed', cleanAgentDiagnostic(String(error?.message ?? error)));

export async function agyAuth({ action, force, signal, prepare, onMethods, onEvents }) {
  let handle, closing, unsubscribe, stopped, failure, result;
  const controller = new AbortController();
  let rejectStop;
  const interrupted = new Promise((_, reject) => { rejectStop = reject; });
  interrupted.catch(() => {});
  const close = () => {
    if (handle && !closing) {
      closing = Promise.resolve().then(() => handle.dispose());
      closing.catch(() => {});
    }
    return closing;
  };
  const stop = error => {
    if (stopped) return;
    stopped = error;
    controller.abort();
    rejectStop(error);
    close();
  };
  const cancel = () => stop(new AgentError('auth-cancelled', 'agy sign-in was cancelled'));
  const timeout = () => stop(new AgentError('auth-timeout', 'agy sign-in timed out'));
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  // Host budgets; the vendor owns its process termination and close deadline.
  const deadline = setTimeout(timeout, action === 'status' ? 10_000 : 15 * 60_000);
  const initializeDeadline = action === 'status' ? undefined : setTimeout(timeout, 10_000);
  const wait = promise => Promise.race([promise, interrupted]);
  try {
    if (stopped) throw stopped;
    // Loading starts no child. Once open is called, await initialization cleanup
    // or dispose a late handle before the cancelled request can settle.
    const open = await wait(Promise.resolve().then(prepare));
    if (stopped) throw stopped;
    handle = await open(controller.signal);
    if (stopped) throw stopped;
    clearTimeout(initializeDeadline);
    const methods = handle.methods.map(method => ({ id: method.id, label: method.label,
      kind: method.requiresKey ? 'api-key' : method.id === 'oauth-personal' ? 'oauth' : 'terminal' }));
    const oauth = handle.methods.find(method => method.id === 'oauth-personal' && !method.requiresKey);
    onMethods?.({ methods, methodId: 'oauth-personal' });
    if (action === 'status') {
      await wait(handle.capabilities.auth?.status());
      // The public status contains localized lines, not an account-state enum.
      result = { auth: 'unknown', methods, login: Boolean(oauth) };
    } else {
      if (!oauth) throw new AgentError('auth-method-unsupported', 'agy did not advertise Google sign-in');
      unsubscribe = handle.subscribe(events => onEvents?.(events));
      if (force) {
        if (!handle.capabilities.auth?.logout) throw new AgentError('auth-logout-unsupported', 'agy did not advertise logout support');
        await wait(handle.capabilities.auth.logout());
      }
      if (stopped) throw stopped;
      result = { methods, completed: await wait(handle.login('oauth-personal')) };
    }
  } catch (error) { failure = failed(error); }
  finally {
    try { await close(); }
    catch (error) { failure = failed(error); failure.closeFailure = true; }
    unsubscribe?.();
    clearTimeout(deadline);
    clearTimeout(initializeDeadline);
    signal.removeEventListener('abort', cancel);
  }
  if (failure) throw failure;
  if (stopped) throw stopped;
  return result;
}
