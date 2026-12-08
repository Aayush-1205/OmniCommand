/**
 * Browser Preview Secret Vault using Web Crypto SubtleCrypto (AES-GCM 256-bit).
 * Encrypts API keys before storing in browser localStorage so raw `sk-...` or
 * `AIza...` keys are never written or visible in plaintext inside DevTools.
 *
 * (In the native Windows Tauri desktop app, keys are never stored in the browser
 * at all—they live exclusively in `%LocalAppData%\OmniCommand\secrets.vault.json`
 * encrypted with Windows DPAPI + v2 app entropy.)
 */

const VAULT_STORAGE_KEY = "omnicommand_preview_vault_v2";
const VAULT_SALT_KEY = "omnicommand_preview_vault_salt_v2";
const LEGACY_SESSION_PREFIX = "omnicommand_preview_key_";
const VAULT_PASSPHRASE_MATERIAL = "OmniCommand-Vault-v2-SubtleCrypto-BrowserPreview";

interface EncryptedVaultRecord {
  v: 2;
  iv: string;
  ct: string;
  hint: string;
  updatedAt: string;
}

type VaultMap = Record<string, EncryptedVaultRecord>;

let cachedKeyPromise: Promise<CryptoKey> | null = null;

export function maskSecretHint(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return "";
  if (trimmed.length >= 4) {
    return `••••${trimmed.slice(-4)}`;
  }
  return "••••";
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function readVaultMap(): VaultMap {
  try {
    const raw = localStorage.getItem(VAULT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as VaultMap) : {};
  } catch {
    return {};
  }
}

function writeVaultMap(map: VaultMap): void {
  try {
    localStorage.setItem(VAULT_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota / sandbox frame errors
  }
}

function getOrCreateVaultSalt(): Uint8Array {
  try {
    const existing = localStorage.getItem(VAULT_SALT_KEY);
    if (existing) {
      const decoded = base64ToBytes(existing);
      if (decoded.length === 16) return decoded;
    }
  } catch {
    // ignore
  }
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  try {
    localStorage.setItem(VAULT_SALT_KEY, bytesToBase64(salt));
  } catch {
    // ignore
  }
  return salt;
}

async function getVaultAesKey(): Promise<CryptoKey> {
  if (cachedKeyPromise) return cachedKeyPromise;

  cachedKeyPromise = (async () => {
    const encoder = new TextEncoder();
    const originScope =
      typeof window !== "undefined" && window.location?.origin
        ? window.location.origin
        : "omnicommand-local";
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      encoder.encode(`${VAULT_PASSPHRASE_MATERIAL}::${originScope}`),
      { name: "PBKDF2" },
      false,
      ["deriveKey"]
    );
    const salt = getOrCreateVaultSalt();
    return crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: salt.buffer as ArrayBuffer,
        iterations: 100_000,
        hash: "SHA-256",
      },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  })();

  return cachedKeyPromise;
}

/**
 * Migrates any legacy plaintext sessionStorage keys into AES-GCM encrypted
 * localStorage records and deletes the legacy plaintext entries.
 */
export async function migrateLegacyPreviewSecrets(providerIds: string[]): Promise<void> {
  if (typeof window === "undefined" || !crypto?.subtle) return;
  for (const id of providerIds) {
    try {
      const legacy = sessionStorage.getItem(`${LEGACY_SESSION_PREFIX}${id}`);
      if (legacy && legacy.trim()) {
        await setPreviewVaultSecret(id, legacy.trim());
        sessionStorage.removeItem(`${LEGACY_SESSION_PREFIX}${id}`);
      }
    } catch {
      // Ignore restricted sessionStorage
    }
  }
}

export async function setPreviewVaultSecret(
  providerId: string,
  plaintext: string
): Promise<{ hint: string | null }> {
  const map = readVaultMap();
  const trimmed = plaintext.trim();

  // Always scrub any legacy sessionStorage key
  try {
    sessionStorage.removeItem(`${LEGACY_SESSION_PREFIX}${providerId}`);
  } catch {
    // ignore
  }

  if (!trimmed) {
    delete map[providerId];
    writeVaultMap(map);
    return { hint: null };
  }

  const key = await getVaultAesKey();
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encoded = new TextEncoder().encode(trimmed);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
    key,
    encoded
  );

  const hint = maskSecretHint(trimmed);
  map[providerId] = {
    v: 2,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf)),
    hint,
    updatedAt: new Date().toISOString(),
  };
  writeVaultMap(map);
  return { hint };
}

export async function getPreviewVaultSecret(providerId: string): Promise<string | null> {
  const map = readVaultMap();
  const entry = map[providerId];
  if (!entry) {
    // Check legacy sessionStorage fallback just in case
    try {
      const legacy = sessionStorage.getItem(`${LEGACY_SESSION_PREFIX}${providerId}`);
      if (legacy && legacy.trim()) {
        await setPreviewVaultSecret(providerId, legacy.trim());
        return legacy.trim();
      }
    } catch {
      // ignore
    }
    return null;
  }

  try {
    const key = await getVaultAesKey();
    const iv = base64ToBytes(entry.iv);
    const ct = base64ToBytes(entry.ct);
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
      key,
      ct.buffer as ArrayBuffer
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    return null;
  }
}

export function getPreviewVaultMeta(providerId: string): {
  exists: boolean;
  hint: string | null;
} {
  const map = readVaultMap();
  const entry = map[providerId];
  if (!entry) return { exists: false, hint: null };
  return { exists: true, hint: entry.hint || null };
}
