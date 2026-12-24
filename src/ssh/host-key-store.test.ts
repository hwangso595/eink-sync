/**
 * Tests for the TOFU SSH host-key store: pin on first sight, accept matching
 * keys, and notify-then-REFUSE on change (never silently re-pin).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  initHostKeyStore,
  verifyHostKey,
  displayFingerprint,
  fingerprintFromKey,
  resetHostKey,
  makeHostVerifier,
  makeExactHostVerifier,
  getPinnedHostFingerprint,
  rememberVerifiedHostAlias,
  rememberVerifiedHostKey,
  _resetStoreForTests,
} from './host-key-store';

function tmpStorePath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostkey-test-'));
  return path.join(dir, 'known-hosts.json');
}

describe('host-key-store', () => {
  afterEach(() => _resetStoreForTests());

  it('pins a host key on first sight and accepts it thereafter', () => {
    initHostKeyStore(tmpStorePath());
    expect(verifyHostKey('10.0.0.41', 'aaaa')).toBe(true);
    expect(verifyHostKey('10.0.0.41', 'aaaa')).toBe(true);
  });

  it('refuses a changed key (does not silently re-pin) and keeps the original pin', () => {
    const handler = jest.fn();
    initHostKeyStore(tmpStorePath(), handler);

    expect(verifyHostKey('host', 'fp1')).toBe(true);  // pin
    expect(verifyHostKey('host', 'fp2')).toBe(false); // changed -> notify + REFUSE
    expect(handler).toHaveBeenCalledWith('host', 'fp1', 'fp2');

    // The original key still verifies; the changed key stays refused (no re-pin).
    expect(verifyHostKey('host', 'fp1')).toBe(true);
    expect(verifyHostKey('host', 'fp2')).toBe(false);
  });

  it('accepts a changed key only after an explicit resetHostKey', () => {
    const handler = jest.fn();
    initHostKeyStore(tmpStorePath(), handler);
    expect(verifyHostKey('host', 'fp1')).toBe(true);
    expect(verifyHostKey('host', 'fp2')).toBe(false);

    resetHostKey('host');
    // After an explicit reset the new key is first-sight again: pinned + accepted.
    expect(verifyHostKey('host', 'fp2')).toBe(true);
  });

  it('tracks hosts independently', () => {
    initHostKeyStore(tmpStorePath());
    expect(verifyHostKey('a', 'k1')).toBe(true);
    expect(verifyHostKey('b', 'k2')).toBe(true);
    expect(verifyHostKey('a', 'k1')).toBe(true);
    expect(verifyHostKey('b', 'k2')).toBe(true);
  });

  it('persists pins across re-initialisation from the same file', () => {
    const storePath = tmpStorePath();
    initHostKeyStore(storePath);
    verifyHostKey('host', 'fp1');

    // Reload from disk with a fresh handler; the pin should survive.
    const handler = jest.fn();
    initHostKeyStore(storePath, handler);
    verifyHostKey('host', 'fp1');
    expect(handler).not.toHaveBeenCalled();
  });

  it('resetHostKey forces a re-pin', () => {
    initHostKeyStore(tmpStorePath());
    verifyHostKey('host', 'fp1');
    resetHostKey('host');
    // After reset the next key is treated as first-sight (pinned, accepted).
    expect(verifyHostKey('host', 'fp-new')).toBe(true);
  });

  it('fingerprintFromKey is stable and key-dependent', () => {
    const a = fingerprintFromKey(Buffer.from('key-material'));
    const b = fingerprintFromKey(Buffer.from('key-material'));
    const c = fingerprintFromKey(Buffer.from('other'));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('makeHostVerifier hashes the key and pins per host', () => {
    initHostKeyStore(tmpStorePath());
    const verify = makeHostVerifier('10.0.0.41');
    expect(verify(Buffer.from('rm-key'))).toBe(true);
    expect(verify(Buffer.from('rm-key'))).toBe(true);
  });

  it('exact verification refuses a different WiFi host key', () => {
    const trustedKey = Buffer.from('usb-tablet-key');
    const mismatch = jest.fn();
    const verifyWifiKey = makeExactHostVerifier(fingerprintFromKey(trustedKey), mismatch);
    expect(verifyWifiKey(trustedKey)).toBe(true);
    expect(mismatch).not.toHaveBeenCalled();
    expect(verifyWifiKey(Buffer.from('different-lan-host-key'))).toBe(false);
    expect(mismatch).toHaveBeenCalledWith(fingerprintFromKey(Buffer.from('different-lan-host-key')));
  });

  it('displays the full unpadded OpenSSH fingerprint', () => {
    expect(displayFingerprint(fingerprintFromKey(Buffer.from('abc'))))
      .toBe('SHA256:ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0');
  });

  it('replaces only the chosen pin on disk and refuses stale approvals', () => {
    const file = tmpStorePath();
    initHostKeyStore(file);
    verifyHostKey('usb', 'original');
    verifyHostKey('wifi', 'original');
    expect(rememberVerifiedHostKey('wifi', 'original', 'reviewed')).toBe(true);
    expect(rememberVerifiedHostKey('wifi', 'original', 'other')).toBe(false);
    initHostKeyStore(file);
    expect(getPinnedHostFingerprint('wifi')).toBe('reviewed');
    expect(getPinnedHostFingerprint('usb')).toBe('original');
    expect(verifyHostKey('wifi', 'original')).toBe(false);
  });

  it('preserves the old pin on a failed replacement', () => {
    const file = tmpStorePath();
    initHostKeyStore(file);
    verifyHostKey('wifi', 'original');
    fs.renameSync(file, file + '.saved');
    fs.mkdirSync(file);
    expect(rememberVerifiedHostKey('wifi', 'original', 'reviewed')).toBe(false);
    expect(getPinnedHostFingerprint('wifi')).toBe('original');
    expect(fs.readdirSync(path.dirname(file)).some(name => name.endsWith('.tmp'))).toBe(false);
  });

  it('copies a USB pin to a WiFi alias only after explicit verification', () => {
    initHostKeyStore(tmpStorePath());
    expect(verifyHostKey('10.11.99.1', 'tablet-fingerprint')).toBe(true);
    expect(rememberVerifiedHostAlias('10.11.99.1', '192.168.1.42')).toBe(true);
    expect(getPinnedHostFingerprint('192.168.1.42')).toBe('tablet-fingerprint');
  });

  it('refuses first-use authentication when a configured pin cannot be persisted', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hostkey-no-dir-'));
    initHostKeyStore(path.join(base, 'missing', 'known-hosts.json'));
    expect(verifyHostKey('192.168.1.42', 'tablet-fingerprint')).toBe(false);
    expect(getPinnedHostFingerprint('192.168.1.42')).toBeNull();
  });
});
