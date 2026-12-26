// Passkey answering and device registration for the tailnet dashboard
// (G6 rulings A/B/C and build conditions V1-V5).
// Loaded ONLY on the tailnet listener; never loaded on 127.0.0.1:8796.

const DEVICE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function bytesToBase64Url(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1)
    binary += String.fromCharCode(bytes[i]);
  return window
    .btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlToBytes(text) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 ? '='.repeat(4 - (padded.length % 4)) : '';
  const binary = atob(padded + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function bytesToHex(buf) {
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// With several projects the page is about one; its requests say which.
function withProject(path) {
  const project = document.body.dataset.project;
  if (project === undefined) return path;
  return `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(project)}`;
}

async function postJson(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data;
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  return { ok: response.ok, status: response.status, data };
}

async function requestAssertion(config) {
  const cred = await navigator.credentials.get({
    publicKey: {
      challenge: base64UrlToBytes(config.challenge),
      rpId: config.rpId,
      timeout: config.timeoutMs,
      userVerification: 'required',
      allowCredentials: config.allowCredentials.map((id) => ({
        type: 'public-key',
        id: base64UrlToBytes(id),
      })),
    },
  });
  if (!cred?.response) throw new Error('No passkey assertion returned.');
  return {
    credential_id: bytesToBase64Url(cred.rawId),
    authenticator_data: bytesToBase64Url(cred.response.authenticatorData),
    client_data_json: bytesToBase64Url(cred.response.clientDataJSON),
    signature: bytesToBase64Url(cred.response.signature),
  };
}

function setCardBusy(card, busy) {
  for (const el of card.querySelectorAll('button, input')) el.disabled = busy;
}

function showConfirm(card, answer, label, answerText, focus = true) {
  const controls = card.querySelector('.ask-controls');
  const confirmBox = card.querySelector('.ask-confirm');
  const choiceEl = card.querySelector('.ask-confirm-choice');
  const noteEl = card.querySelector('.ask-confirm-note');
  const noteInput = card.querySelector('.ask-note');
  const status = card.querySelector('.ask-status');
  if (!confirmBox || !choiceEl) return;
  card.dataset.pendingAnswer = answer;
  if (answerText !== undefined) card.dataset.pendingText = answerText;
  else delete card.dataset.pendingText;
  card.dataset.pendingLabel = label;
  choiceEl.textContent = label;
  const note =
    noteInput instanceof window.HTMLInputElement ? noteInput.value.trim() : '';
  if (noteEl) {
    if (note) {
      noteEl.textContent = `Note: ${note}`;
      noteEl.hidden = false;
    } else {
      noteEl.textContent = '';
      noteEl.hidden = true;
    }
  }
  if (controls instanceof window.HTMLElement) controls.hidden = true;
  confirmBox.hidden = false;
  if (status) status.textContent = '';
  if (focus) {
    const submitBtn = confirmBox.querySelector('.ask-confirm-submit');
    if (submitBtn instanceof window.HTMLButtonElement) submitBtn.focus();
  }
}

function cancelConfirm(card) {
  delete card.dataset.pendingAnswer;
  delete card.dataset.pendingText;
  delete card.dataset.pendingLabel;
  const controls = card.querySelector('.ask-controls');
  const confirmBox = card.querySelector('.ask-confirm');
  const status = card.querySelector('.ask-status');
  if (confirmBox instanceof window.HTMLElement) confirmBox.hidden = true;
  if (controls instanceof window.HTMLElement) controls.hidden = false;
  if (status) status.textContent = '';
}

function restoreConfirmViews() {
  const brief = document.getElementById('view-brief');
  if (!brief) return;
  for (const card of brief.querySelectorAll('article.ask[data-ask-slug]')) {
    const answer = card.dataset.pendingAnswer;
    const label = card.dataset.pendingLabel;
    if (!answer || !label) continue;
    const answerText = card.dataset.pendingText;
    showConfirm(card, answer, label, answerText, false);
  }
}

async function answerAsk(card, answer, answerText) {
  const slug = card.dataset.askSlug;
  const status = card.querySelector('.ask-status');
  const noteInput = card.querySelector('.ask-note');
  const note = noteInput ? noteInput.value : '';
  if (!slug || !answer.trim()) {
    if (status) status.textContent = 'Enter an answer first.';
    return;
  }
  if (
    !navigator.credentials ||
    typeof navigator.credentials.get !== 'function'
  ) {
    if (status)
      status.textContent = 'This browser does not support passkeys here.';
    return;
  }
  setCardBusy(card, true);
  if (status) status.textContent = 'Requesting passkey challenge...';
  const payload = {
    ask: slug,
    answer,
    ...(answerText !== undefined ? { answer_text: answerText } : {}),
    note,
  };
  try {
    const ch = await postJson(withProject('/api/ask/challenge'), payload);
    if (!ch.ok) {
      if (status)
        status.textContent = ch.data.error || `Refused (${ch.status}).`;
      setCardBusy(card, false);
      return;
    }
    if (status) status.textContent = 'Confirm with your passkey...';
    const assertion = await requestAssertion(ch.data);
    if (status) status.textContent = 'Verifying...';
    const res = await postJson(withProject('/api/ask/answer'), {
      ...payload,
      nonce: ch.data.nonce,
      assertion,
    });
    if (!res.ok) {
      if (status)
        status.textContent = res.data.error || `Refused (${res.status}).`;
      setCardBusy(card, false);
      return;
    }
    if (status) status.textContent = 'Answered.';
    delete card.dataset.pendingAnswer;
    delete card.dataset.pendingText;
    delete card.dataset.pendingLabel;
    if (noteInput) noteInput.value = '';
    const textInput = card.querySelector('.ask-text');
    if (textInput) textInput.value = '';
    const otherInput = card.querySelector('.ask-other-text');
    if (otherInput) otherInput.value = '';
    // Ask client.js to pull fresh views right away if SSE hasn't delivered yet.
    window.dispatchEvent(new window.CustomEvent('factory:refresh'));
  } catch (err) {
    if (status)
      status.textContent =
        err && err.name === 'NotAllowedError'
          ? 'Passkey confirmation was cancelled.'
          : 'Could not complete passkey confirmation.';
    setCardBusy(card, false);
  }
}

function wireBrief() {
  const brief = document.getElementById('view-brief');
  if (!brief) return;
  brief.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof window.Element)) return;
    const card = target.closest('article.ask[data-ask-slug]');
    if (!(card instanceof window.HTMLElement)) return;
    const backBtn = target.closest('button.ask-confirm-back');
    if (backBtn instanceof window.HTMLButtonElement) {
      cancelConfirm(card);
      return;
    }
    const submitBtn = target.closest('button.ask-confirm-submit');
    if (submitBtn instanceof window.HTMLButtonElement) {
      const answer = card.dataset.pendingAnswer || '';
      const answerText = card.dataset.pendingText;
      void answerAsk(card, answer, answerText);
      return;
    }
    const btn = target.closest('button.option-btn');
    if (!(btn instanceof window.HTMLButtonElement)) return;
    const status = card.querySelector('.ask-status');
    if (btn.dataset.answerOther === 'true') {
      const input = card.querySelector('.ask-other-text');
      const text =
        input instanceof window.HTMLInputElement ? input.value.trim() : '';
      if (!text) {
        if (status) status.textContent = 'Enter your answer first.';
        if (input instanceof window.HTMLInputElement) input.focus();
        return;
      }
      showConfirm(card, 'other', `Other: ${text}`, text);
      return;
    }
    if (btn.dataset.answerText === 'true') {
      const input = card.querySelector('.ask-text');
      const value = input instanceof window.HTMLInputElement ? input.value : '';
      if (!value.trim()) {
        if (status) status.textContent = 'Enter an answer first.';
        if (input instanceof window.HTMLInputElement) input.focus();
        return;
      }
      showConfirm(card, value, value.trim());
      return;
    }
    const answer = btn.dataset.optionId || '';
    const label =
      btn.dataset.optionLabel ||
      btn.querySelector('.option-label')?.textContent?.trim() ||
      answer;
    if (!answer) return;
    showConfirm(card, answer, label);
  });
  brief.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    const target = event.target;
    if (!(target instanceof window.HTMLInputElement)) return;
    const card = target.closest('article.ask[data-ask-slug]');
    if (!(card instanceof window.HTMLElement)) return;
    if (target.classList.contains('ask-other-text')) {
      event.preventDefault();
      card.querySelector('button.ask-other-btn')?.click();
    } else if (target.classList.contains('ask-text')) {
      event.preventDefault();
      card.querySelector('button[data-answer-text="true"]')?.click();
    }
  });
  window.addEventListener('factory:brief-updated', restoreConfirmViews);
}

async function createPasskey(device, rpId) {
  const credential = await navigator.credentials.create({
    publicKey: {
      rp: { name: document.title, id: rpId },
      user: {
        id: window.crypto.getRandomValues(new Uint8Array(16)),
        name: device,
        displayName: device,
      },
      challenge: window.crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: {
        userVerification: 'required',
        residentKey: 'preferred',
      },
      attestation: 'none',
      timeout: 60_000,
    },
  });
  const spki = credential?.response?.getPublicKey?.();
  if (!spki)
    throw new Error('The browser did not return the passkey public key.');
  return {
    device,
    credential_id: bytesToBase64Url(credential.rawId),
    public_key: bytesToBase64Url(spki),
    fingerprint: bytesToHex(await window.crypto.subtle.digest('SHA-256', spki)),
    added_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
}

function wireDevices() {
  const popover = document.getElementById('passkey-popover');
  if (!popover) return;
  const add = document.getElementById('passkey-create');
  const device = document.getElementById('passkey-device');
  const target = document.getElementById('passkey-remove-target');
  const remove = document.getElementById('passkey-remove');
  const reason = document.getElementById('passkey-remove-reason');
  const warning = document.getElementById('passkey-compromised-warning');
  const status = document.getElementById('passkey-reg-status');
  const confirm = document.getElementById('passkey-confirm');
  const link = document.getElementById('passkey-pr');
  const recovery = document.getElementById('passkey-recovery');
  let config;
  let pending;
  let busy = false;

  function controls() {
    add.disabled = busy || !config?.devices.length;
    device.disabled = busy || !config;
    recovery.disabled = device.disabled;
    remove.disabled = busy || (config?.devices.length ?? 0) < 2;
    target.disabled = remove.disabled;
    reason.disabled = remove.disabled;
    confirm.disabled = busy;
    confirm.hidden = !pending;
    confirm.textContent = pending?.assertion
      ? 'Retry submission'
      : 'Confirm with a registered passkey';
  }

  async function loadDevices() {
    if (busy) return;
    busy = true;
    controls();
    try {
      const response = await fetch('/api/passkey/config', {
        cache: 'no-store',
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      config = data;
      target.replaceChildren(
        ...config.devices.map(
          (key) =>
            new window.Option(
              `${key.device} · ${key.groupedFingerprint}`,
              key.fingerprint,
            ),
        ),
      );
      if (config.devices.length === 0)
        status.textContent =
          'Register the first owner passkey through recovery.';
    } catch {
      config = undefined;
      status.textContent =
        'Could not load registered passkeys. Reopen this panel to try again.';
    } finally {
      busy = false;
      controls();
    }
  }

  async function prepare(action) {
    pending = undefined;
    link.hidden = true;
    busy = true;
    controls();
    try {
      let change;
      if (action === 'add' || action === 'recover') {
        const name = device.value.trim().toLowerCase();
        if (!DEVICE_RE.test(name)) {
          status.textContent =
            'Use lowercase letters, digits, or hyphens (e.g. iphone, mac).';
          return;
        }
        if (!navigator.credentials?.create) {
          status.textContent =
            'This browser does not support passkey creation.';
          return;
        }
        status.textContent = 'Create a passkey on this device.';
        const entry = await createPasskey(name, config.rpId);
        if (action === 'recover') {
          const file = new window.Blob(
            [JSON.stringify([entry], null, 2) + '\n'],
            { type: 'application/json' },
          );
          const url = window.URL.createObjectURL(file);
          const download = document.createElement('a');
          download.href = url;
          download.download = 'owner-keys.json';
          download.click();
          window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
          status.textContent = 'Recovery entry downloaded for manual review.';
          return;
        }
        change = { action, entry };
      } else {
        change = { action, fingerprint: target.value, reason: reason.value };
      }
      const result = await postJson('/api/passkey/change', change);
      if (!result.ok) {
        status.textContent =
          result.data.error || 'Could not prepare the device change.';
        return;
      }
      pending = result.data;
      const key = pending.target;
      const compromised =
        action === 'remove' && change.reason === 'compromised';
      const verb =
        action === 'add'
          ? 'Add'
          : compromised
            ? 'Revoke compromised passkey'
            : 'Remove';
      status.textContent = `${verb} ${key.device} · ${key.groupedFingerprint}`;
    } catch (err) {
      status.textContent =
        err?.name === 'NotAllowedError'
          ? 'Passkey creation was cancelled.'
          : 'Could not prepare the device change.';
    } finally {
      busy = false;
      controls();
    }
  }

  async function submit() {
    if (!pending || busy) return;
    busy = true;
    controls();
    try {
      pending.assertion ??= await requestAssertion(pending);
      const result = await postJson('/api/passkey/confirm', {
        nonce: pending.nonce,
        assertion: pending.assertion,
      });
      if (result.status !== 502) pending = undefined;
      if (!result.ok) {
        status.textContent =
          result.data.error || 'Could not confirm the device change.';
        return;
      }
      link.href = result.data.url;
      link.hidden = false;
      status.textContent = 'Pull request opened for review.';
    } catch (err) {
      status.textContent =
        err?.name === 'NotAllowedError'
          ? 'Passkey confirmation was cancelled. You can try again.'
          : 'Could not complete passkey confirmation.';
    } finally {
      busy = false;
      controls();
    }
  }

  controls();
  popover.addEventListener('toggle', (event) => {
    if (event.newState === 'open') void loadDevices();
  });
  add.addEventListener('click', () => void prepare('add'));
  remove.addEventListener('click', () => void prepare('remove'));
  reason.addEventListener('change', () => {
    pending = undefined;
    status.textContent = '';
    controls();
    warning.hidden = reason.value !== 'compromised';
  });
  recovery.addEventListener('click', () => void prepare('recover'));
  confirm.addEventListener('click', () => void submit());
}

// The chat view's box: each message is confirmed with a passkey, over a
// challenge the server builds from the role, its session and the exact text.
function wireChat() {
  const form = document.getElementById('chat-form');
  const input = document.getElementById('chat-text');
  const status = document.getElementById('chat-status');
  const button = document.getElementById('chat-send');
  if (!form || !input || !status || !button) return;
  let busy = false;

  function setBusy(value) {
    busy = value;
    input.disabled = value;
    button.disabled = value;
  }

  async function send() {
    if (busy) return;
    const role = document.getElementById('chat-log')?.dataset.role || 'lead';
    const text = input.value;
    if (!text.trim()) {
      status.textContent = 'Write a message first.';
      input.focus();
      return;
    }
    if (!navigator.credentials?.get) {
      status.textContent = 'This browser does not support passkeys here.';
      return;
    }
    setBusy(true);
    status.textContent = 'Requesting passkey challenge...';
    try {
      const ch = await postJson(withProject('/api/chat/challenge'), {
        role,
        text,
      });
      if (!ch.ok) {
        status.textContent = ch.data.error || `Refused (${ch.status}).`;
        return;
      }
      status.textContent = 'Confirm with your passkey...';
      const assertion = await requestAssertion(ch.data);
      status.textContent = 'Sending...';
      const res = await postJson(withProject('/api/chat/send'), {
        role,
        text,
        nonce: ch.data.nonce,
        assertion,
      });
      if (!res.ok) {
        status.textContent = res.data.error || `Refused (${res.status}).`;
        return;
      }
      input.value = '';
      status.textContent = `Sent to the ${role}.`;
      window.dispatchEvent(new window.CustomEvent('factory:chat-refresh'));
    } catch (err) {
      status.textContent =
        err && err.name === 'NotAllowedError'
          ? 'Passkey confirmation was cancelled.'
          : 'Could not complete passkey confirmation.';
    } finally {
      setBusy(false);
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void send();
  });
  // Enter starts a new line, as in a message; Command or Control with Enter sends.
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    void send();
  });
}

wireBrief();
wireDevices();
wireChat();
