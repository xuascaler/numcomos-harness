export const WEB_MODEL_PROVIDER = 'lobster-web';

/** A model ID may itself be namespaced, e.g. "vendor/model". */
export function webModelId(ref: string) {
  const prefix = WEB_MODEL_PROVIDER + '/';
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}
