import { api } from '../api.js';
import { deriveLoginKey, prepareNewPassword } from '../crypto.js';
import { h, mount, toast } from '../util.js';
import {
  currentSubscription, disablePush, enablePush, needsHomeScreen, pushSupported, testPush,
} from '../push.js';

/**
 * Changing your own PIN or password.
 *
 * Available to everybody, because a credential that only an administrator can
 * change is a credential nobody ever changes — and a kitchen PIN that has been
 * the same since opening day is known to people who left months ago.
 */
export function openAccountDialog({ role, name, email: myEmail, isRecovery, canAlert = false }) {
  const isAdmin = role === 'admin';
  // An administrator changes either their password or their PIN; both are
  // confirmed with the current password.
  let mode = isAdmin ? 'password' : 'pin';
  const usesPassword = isAdmin;
  // Only people something is addressed to are offered alerts: managers, the
  // storeroom, and anyone who asks the storeroom for things.
  const canSeeAlerts = canAlert && pushSupported();
  const error = h('p.muted', { style: { minHeight: '1.2rem', fontSize: '.85rem' } });

  const current = h('input', {
    type: 'password',
    inputmode: usesPassword ? 'text' : 'numeric',
    placeholder: usesPassword ? 'Current password' : 'Current PIN',
    autocomplete: 'current-password',
  });
  const next = h('input', { type: 'password', autocomplete: 'new-password' });
  const confirm = h('input', { type: 'password', autocomplete: 'new-password' });
  const nextLabel = h('span');
  const intro = h('p.muted', { style: { fontSize: '.85rem' } });
  const saveButton = h('button.btn-primary');

  const paintMode = () => {
    const pinMode = mode === 'pin';
    const range = isAdmin ? '6 to 10 digits' : '4 to 10 digits';
    for (const input of [next, confirm]) input.inputMode = pinMode ? 'numeric' : 'text';
    next.value = '';
    confirm.value = '';
    next.placeholder = pinMode ? `New PIN (${range})` : 'New password (10+ characters)';
    confirm.placeholder = pinMode ? 'Repeat the new PIN' : 'Repeat the new password';
    nextLabel.textContent = pinMode ? 'New PIN' : 'New password';
    saveButton.textContent = pinMode ? (isAdmin ? 'Save my PIN' : 'Change PIN') : 'Change password';
    intro.textContent = pinMode
      ? (isAdmin
        ? 'A PIN lets you sign in quickly on the keypad. Your email and password keep working too. Confirm it with your current password.'
        : 'Pick a PIN only you know. Everyone needs a different one, so the day sheets show who entered them.')
      : 'Choose something long. It does not need to be complicated — a few unrelated words is stronger than one word with symbols in it.';
    modeButtons.forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    error.textContent = '';
  };
  const modeButtons = isAdmin ? [['password', 'Password'], ['pin', 'PIN']].map(([key, label]) => h('button', {
    type: 'button', dataset: { mode: key }, onclick: () => { mode = key; paintMode(); },
  }, label)) : [];

  const save = async (event) => {
    if (!current.value || !next.value) {
      error.textContent = 'Fill in every box';
      return;
    }
    const pinMode = mode === 'pin';
    if (next.value !== confirm.value) {
      error.textContent = pinMode ? 'The two new PINs do not match' : 'The two new passwords do not match';
      return;
    }
    if (pinMode && isAdmin && !/^\d{6,10}$/.test(next.value)) {
      error.textContent = 'Your PIN must be 6 to 10 digits';
      return;
    }

    if (!pinMode && next.value.length < 10) {
      error.textContent = 'The new password must be at least 10 characters';
      return;
    }
    if (!pinMode && /^\d+$/.test(next.value)) {
      error.textContent = 'A password of only digits is a PIN. Include some words or letters.';
      return;
    }

    event.target.disabled = true;
    error.textContent = 'Saving…';
    try {
      if (usesPassword) {
        // Both the current and the new password are stretched here; neither
        // reaches the server in the clear.
        const params = await api.passwordSalt(myEmail);
        const currentPasswordKey = await deriveLoginKey(current.value, params.salt, params.iterations);
        await api.changeCredentials(pinMode
          ? { currentPasswordKey, newPin: next.value }
          : { currentPasswordKey, ...(await prepareNewPassword(next.value)) });
      } else {
        await api.changeCredentials({ currentPin: current.value, newPin: next.value });
      }

      toast(pinMode ? (isAdmin ? 'PIN saved: you can sign in with it on the keypad' : 'PIN changed') : 'Password changed', 'good');
      dialog.close();
    } catch (err) {
      error.textContent = err.message;
      event.target.disabled = false;
    }
  };

  const body = isRecovery
    ? h('div',
      h('div.alert.warn',
        h('span.alert-icon', '🔑'),
        h('div',
          h('div.alert-title', 'You are signed in with the emergency recovery PIN'),
          h('div.alert-detail',
            'That PIN lives on the server rather than in this app, so it cannot be changed here. '
            + 'Create a proper administrator account for yourself under Users & data, then sign in '
            + 'with that.'),
        )))
    : h('div',
      isAdmin ? h('nav.page-tabs', { 'aria-label': 'What to change', style: { marginBottom: '.6rem' } }, modeButtons) : null,
      intro,
      h('label.field', h('span', usesPassword ? 'Current password' : 'Current PIN'), current),
      h('label.field', nextLabel, next),
      h('label.field', h('span', 'Repeat it'), confirm),
      error,
      h('div.btn-row', { style: { justifyContent: 'flex-end' } },
        h('button', { onclick: () => dialog.close() }, 'Cancel'),
        saveButton,
      ));
  saveButton.addEventListener('click', save);
  paintMode();

  const dialog = h('dialog', {
    style: {
      border: '1px solid var(--border)', borderRadius: 'var(--radius)',
      background: 'var(--surface)', color: 'var(--text)',
      maxWidth: '420px', width: '92vw', padding: '1.2rem',
    },
  },
    h('div.card-head',
      h('h2', 'My account'),
      h('button.btn-sm.btn-ghost', { onclick: () => dialog.close() }, '✕'),
    ),
    h('p.muted', { style: { fontSize: '.85rem', marginTop: '-.4rem' } },
      `Signed in as ${name}`),
    body,
    canSeeAlerts ? alertsSection() : null,
  );

  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  dialog.showModal();
  if (!isRecovery) setTimeout(() => current.focus(), 0);

  /**
   * Alerts on this device.
   *
   * Rendered into a placeholder rather than awaited before opening, so the
   * dialog never waits on a service worker to appear.
   */
  function alertsSection() {
    const host = h('div', { style: { marginTop: '1.1rem', paddingTop: '.9rem', borderTop: '1px solid var(--border)' } });
    const status = h('p.muted', { style: { fontSize: '.85rem', minHeight: '1.2rem' } });

    const draw = (subscribed) => {
      const busy = (button, label) => { button.disabled = true; button.textContent = label; };

      const turnOn = h('button.btn-primary', {
        onclick: async (event) => {
          busy(event.target, 'Asking…');
          try {
            await enablePush();
            toast('Alerts are on for this device', 'good');
            draw(true);
          } catch (err) {
            status.textContent = err.message;
            event.target.disabled = false;
            event.target.textContent = 'Alert me on this device';
          }
        },
      }, 'Alert me on this device');

      const turnOff = h('button', {
        onclick: async (event) => {
          busy(event.target, 'Turning off…');
          await disablePush().catch(() => {});
          toast('Alerts are off for this device');
          draw(false);
        },
      }, 'Turn off');

      const tryIt = h('button.btn-sm', {
        onclick: async (event) => {
          busy(event.target, 'Sending…');
          try {
            await testPush();
            status.textContent = 'Sent. It should appear within a few seconds.';
          } catch (err) {
            status.textContent = err.message;
          }
          event.target.disabled = false;
          event.target.textContent = 'Send a test';
        },
      }, 'Send a test');

      mount(host,
        h('h3', { style: { fontSize: '.95rem', marginBottom: '.35rem' } }, 'Alerts on this device'),
        h('p.muted', { style: { fontSize: '.85rem' } },
          subscribed
            ? 'This device is alerted when something needs you: a storeroom request, a submitted day.'
            : 'Get a notification the moment something needs you, even with the app closed. Each '
              + 'device is turned on once — a phone and a computer are two separate permissions.'),
        needsHomeScreen() && !subscribed
          ? h('div.guide-note.warn', { style: { marginTop: 0, fontSize: '.83rem' } },
            h('strong', 'On an iPhone or iPad: '),
            'add this site to your Home Screen first (Share → Add to Home Screen) and open it from '
            + 'there. Apple only allows alerts for sites added that way.')
          : null,
        status,
        h('div.btn-row', subscribed ? [turnOff, tryIt] : [turnOn]),
      );
    };

    currentSubscription().then((sub) => draw(Boolean(sub))).catch(() => draw(false));
    return host;
  }
}
