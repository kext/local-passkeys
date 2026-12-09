(() => {
  const channel = "local-passkeys";
  const credentials = navigator.credentials;
  if (!credentials || !window.isSecureContext) return;
  const pending = new Map();
  const b64 = (value) => {
    const bytes = ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : new Uint8Array(value);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  };
  const buffer = (value) =>
    Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
      c.charCodeAt(0),
    ).buffer;
  const encode = (value) => {
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value))
      return b64(value);
    if (Array.isArray(value)) return value.map(encode);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, encode(v)]),
      );
    return value;
  };
  const makeCredential = (data) => {
    const response = { clientDataJSON: buffer(data.clientDataJSON) };
    const result = {
      id: data.id,
      rawId: buffer(data.id),
      type: "public-key",
      authenticatorAttachment: "platform",
      response,
      getClientExtensionResults: () => structuredClone(data.extensions || {}),
    };
    if (data.operation === "create") {
      response.attestationObject = buffer(data.attestationObject);
      response.getAuthenticatorData = () => buffer(data.authenticatorData);
      response.getPublicKey = () => buffer(data.publicKey);
      response.getPublicKeyAlgorithm = () => -7;
      response.getTransports = () => ["internal"];
    } else {
      response.authenticatorData = buffer(data.authenticatorData);
      response.signature = buffer(data.signature);
      response.userHandle = buffer(data.userHandle);
    }
    result.toJSON = () => ({
      id: data.id,
      rawId: data.id,
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: structuredClone(data.extensions || {}),
      response:
        data.operation === "create"
          ? {
              clientDataJSON: data.clientDataJSON,
              attestationObject: data.attestationObject,
              authenticatorData: data.authenticatorData,
              publicKey: data.publicKey,
              publicKeyAlgorithm: -7,
              transports: ["internal"],
            }
          : {
              clientDataJSON: data.clientDataJSON,
              authenticatorData: data.authenticatorData,
              signature: data.signature,
              userHandle: data.userHandle,
            },
    });
    return result;
  };
  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (data?.channel !== channel || data.kind !== "result") return;
    const entry = pending.get(data.id);
    if (!entry) return;
    if (data.fallback) {
      entry.native();
    } else if (data.error) {
      entry.finish(new DOMException(data.error.message, data.error.name));
    } else {
      try {
        entry.finish(null, makeCredential(data.result));
      } catch {
        entry.finish(
          new DOMException("Invalid credential response.", "UnknownError"),
        );
      }
    }
  });
  const focused = () =>
    new Promise((resolve) => {
      if (document.hasFocus()) return resolve(true);
      const done = (value) => {
        clearTimeout(timer);
        window.removeEventListener("focus", onFocus);
        resolve(value);
      };
      const onFocus = () => done(true);
      const timer = setTimeout(() => done(document.hasFocus()), 1000);
      window.addEventListener("focus", onFocus);
      window.focus();
    });
  const askNative = () =>
    new Promise((resolve) => {
      const host = document.createElement("div");
      const root = host.attachShadow({ mode: "closed" });
      root.innerHTML = `<style>
      .box { all: initial; position: fixed; top: 12px; right: 12px; z-index: 2147483647;
        font: 14px sans-serif; background: #fff; color: #111; border: 1px solid #888;
        border-radius: 6px; padding: 10px; display: flex; gap: 8px; align-items: center; }
      button { font: inherit; }
    </style>
    <div class="box"><span>Local Passkeys: use the native passkey?</span>
    <button id="go">Continue</button><button id="no">Cancel</button></div>`;
      const close = (value) => {
        host.remove();
        resolve(value);
      };
      root.getElementById("go").addEventListener("click", () => close(true));
      root.getElementById("no").addEventListener("click", () => close(false));
      document.documentElement.append(host);
    });
  for (const operation of ["create", "get"]) {
    const original = credentials[operation];
    Object.defineProperty(credentials, operation, {
      configurable: true,
      writable: true,
      value: function (options) {
        if (this !== credentials || !options?.publicKey)
          return Reflect.apply(original, this, arguments);
        if (window !== window.top)
          return Promise.reject(
            new DOMException(
              "Embedded frames are unsupported.",
              "NotAllowedError",
            ),
          );
        if (operation === "get" && options.mediation === "conditional")
          return Reflect.apply(original, this, arguments);
        return new Promise((resolve, reject) => {
          const id = crypto.randomUUID();
          const signal = options.signal;
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          let done = false;
          const finish = (error, result) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            pending.delete(id);
            window.postMessage(
              { channel, kind: "cancel", id },
              location.origin,
            );
            if (error) reject(error);
            else resolve(result);
          };
          const abort = () =>
            finish(
              signal.reason || new DOMException("Cancelled.", "AbortError"),
            );
          const cleanup = () => {
            done = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            pending.delete(id);
            window.postMessage(
              { channel, kind: "cancel", id },
              location.origin,
            );
          };
          const native = async () => {
            if (done) return;
            cleanup();
            try {
              if (
                !(navigator.userActivation?.isActive && (await focused())) &&
                !(await askNative())
              )
                throw new DOMException(
                  "The request was cancelled.",
                  "NotAllowedError",
                );
              resolve(Reflect.apply(original, credentials, [options]));
            } catch (error) {
              reject(error);
            }
          };
          const hint = Number(options.publicKey.timeout);
          const timeout =
            Number.isFinite(hint) && hint > 0
              ? Math.min(Math.max(hint, 15000), 120000)
              : 120000;
          const timer = setTimeout(
            () =>
              finish(
                new DOMException("The request expired.", "NotAllowedError"),
              ),
            timeout,
          );
          pending.set(id, { finish, native });
          signal?.addEventListener("abort", abort, { once: true });
          window.postMessage(
            {
              channel,
              kind: "request",
              id,
              operation,
              options: encode(options.publicKey),
            },
            location.origin,
          );
        });
      },
    });
  }
})();
