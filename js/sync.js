/* BudgetMe — sync.js
   Sincronizzazione con Firebase Firestore
   I dati vengono cifrati PRIMA di lasciare il dispositivo */

import { encrypt, decrypt, generateSalt, hashPassword, verifyPassword } from './crypto.js';
import { exportAllData, importAllData } from './db.js';
import { toast } from './utils.js';

// ── STATO SINCRONIZZAZIONE ─────────────────────────────────────────────────
let _db      = null;  // Firestore instance
let _auth    = null;  // Firebase Auth instance
let _user    = null;  // Utente corrente
let _encPwd  = null;  // Password di cifratura (solo in memoria, mai salvata)
let _syncTimer = null;

export const syncState = {
  isLoggedIn:  false,
  isEncReady:  false,
  lastSync:    null,
  syncing:     false,
  userId:      null,
};

// ── INIT FIREBASE ───────────────────────────────────────────────────────────
export function initFirebase(firebaseApp, firestoreDb, firebaseAuth) {
  _db   = firestoreDb;
  _auth = firebaseAuth;

  // Ascolta cambio stato autenticazione
  _auth.onAuthStateChanged(async (user) => {
    if (user) {
      _user = user;
      syncState.isLoggedIn = true;
      syncState.userId = user.uid;
      await ripristinaSblocco();
      document.dispatchEvent(new CustomEvent('auth:loggedin', { detail: user }));
    } else {
      _user = null;
      _encPwd = null;
      syncState.isLoggedIn  = false;
      syncState.isEncReady  = false;
      syncState.userId = null;
      document.dispatchEvent(new CustomEvent('auth:loggedout'));
    }
    updateSyncUI();
  });
}

// Password di cifratura salvata sul dispositivo:
//   sessionStorage '_bm_enc'         → dura finché l'app resta aperta (ricarica compresa)
//   localStorage   '_bm_enc_ricorda' → resta anche dopo aver chiuso l'app ("Ricorda su questo dispositivo")
// Al login si riprende quella che c'è, solo se è ancora quella giusta. Non scarica dati dal cloud.
async function ripristinaSblocco() {
  const salvata = sessionStorage.getItem('_bm_enc') || localStorage.getItem('_bm_enc_ricorda');
  if (!salvata || !_user) return;
  try {
    const meta = await _db.collection('users').doc(_user.uid)
      .collection('meta').doc('encryption').get();
    if (!meta.exists) return;
    const { salt, verifyToken } = meta.data();
    if (!(await verifyPassword(salvata, salt, verifyToken))) {
      sessionStorage.removeItem('_bm_enc');
      localStorage.removeItem('_bm_enc_ricorda');
      return;
    }
    _encPwd = salvata;
    syncState.isEncReady = true;
  } catch (e) {
    console.warn('[BudgetMe] ripristino sblocco non riuscito:', e);
  }
}

// ── AUTENTICAZIONE ──────────────────────────────────────────────────────────
export async function loginWithGoogle() {
  const provider = new firebase.auth.GoogleAuthProvider();
  try {
    await _auth.signInWithPopup(provider);
  } catch(e) {
    console.error('Login error:', e);
    toast('Errore di accesso. Riprova.', 'error');
  }
}

export async function logout() {
  _encPwd = null;
  sessionStorage.removeItem('_bm_enc');
  localStorage.removeItem('_bm_enc_ricorda');
  syncState.isEncReady = false;
  await _auth.signOut();
  toast('Disconnesso');
  updateSyncUI();
}

// "Ricorda su questo dispositivo": la password resta in localStorage e l'app non la chiede più,
// nemmeno dopo aver chiuso l'app. I dati nel cloud restano cifrati. "Disconnetti" la cancella.
export function ricordaAttivo() {
  return !!localStorage.getItem('_bm_enc_ricorda');
}

export function impostaRicorda(attiva) {
  if (attiva && _encPwd) localStorage.setItem('_bm_enc_ricorda', _encPwd);
  else localStorage.removeItem('_bm_enc_ricorda');
}

// ── GESTIONE PASSWORD DI CIFRATURA ──────────────────────────────────────────

// Controlla se l'utente ha già configurato la cifratura su Firestore
export async function hasEncryptionSetup() {
  if (!_user) return false;
  try {
    const doc = await _db.collection('users').doc(_user.uid)
      .collection('meta').doc('encryption').get();
    return doc.exists;
  } catch { return false; }
}

// Prima configurazione: imposta password e carica i dati locali cifrati
export async function setupEncryption(password, ricorda = false) {
  if (!_user) throw new Error('Non autenticato');
  const salt        = generateSalt();
  const verifyToken = await hashPassword(password, salt);

  await _db.collection('users').doc(_user.uid)
    .collection('meta').doc('encryption')
    .set({ salt, verifyToken, createdAt: new Date().toISOString() });

  _encPwd = password;
  syncState.isEncReady = true;
  sessionStorage.setItem('_bm_enc', password);
  impostaRicorda(ricorda);

  // Prima sync: carica i dati locali su Firestore
  await uploadData();
  toast('Sincronizzazione configurata', 'success');
  updateSyncUI();
}

// Login con password esistente
export async function unlockWithPassword(password, ricorda = false) {
  if (!_user) throw new Error('Non autenticato');
  const meta = await _db.collection('users').doc(_user.uid)
    .collection('meta').doc('encryption').get();

  if (!meta.exists) throw new Error('Cifratura non configurata');
  const { salt, verifyToken } = meta.data();

  const ok = await verifyPassword(password, salt, verifyToken);
  if (!ok) throw new Error('Password errata');

  _encPwd = password;
  syncState.isEncReady = true;
  // Salva in sessionStorage per sopravvivere al reload (si cancella alla chiusura dell'app)
  sessionStorage.setItem('_bm_enc', password);
  impostaRicorda(ricorda);

  // Scarica e applica dati da Firestore
  await downloadData();
  toast('Sincronizzazione attiva', 'success');
  updateSyncUI();
  return true;
}

// ── UPLOAD (locale → Firestore) ─────────────────────────────────────────────
export async function uploadData() {
  if (!_user || !_encPwd) return;
  if (syncState.syncing) return;

  try {
    syncState.syncing = true;
    updateSyncUI();

    const meta = await _db.collection('users').doc(_user.uid)
      .collection('meta').doc('encryption').get();
    const { salt } = meta.data();

    const data      = await exportAllData();
    const encrypted = await encrypt(data, _encPwd, salt);

    await _db.collection('users').doc(_user.uid)
      .collection('data').doc('backup')
      .set({
        encrypted,
        updatedAt:   new Date().toISOString(),
        deviceId:    getDeviceId(),
        version:     data.version
      });

    syncState.lastSync = new Date();
    localStorage.setItem('lastSync', syncState.lastSync.toISOString());
    toast('✓ Dati sincronizzati', 'success');
  } catch(e) {
    console.error('Upload error:', e);
    toast('Errore sincronizzazione', 'error');
  } finally {
    syncState.syncing = false;
    updateSyncUI();
  }
}

// ── DOWNLOAD (Firestore → locale) ───────────────────────────────────────────
export async function downloadData() {
  if (!_user || !_encPwd) return;

  try {
    syncState.syncing = true;
    updateSyncUI();

    const meta = await _db.collection('users').doc(_user.uid)
      .collection('meta').doc('encryption').get();
    const { salt } = meta.data();

    const backup = await _db.collection('users').doc(_user.uid)
      .collection('data').doc('backup').get();

    if (!backup.exists) {
      // Nessun dato su Firestore — è il primo login, carica i dati locali
      await uploadData();
      return;
    }

    const { encrypted, deviceId, updatedAt } = backup.data();

    // Confronta timestamp: se il cloud è più vecchio del locale, non scaricare
    const lastLocalSync = localStorage.getItem('lastSync');
    const cloudTime = updatedAt ? new Date(updatedAt).getTime() : 0;
    const localTime = lastLocalSync ? new Date(lastLocalSync).getTime() : 0;

    if (cloudTime <= localTime) {
      // Il locale è aggiornato quanto o più del cloud — non sovrascrivere
      console.log('[BudgetMe] Dati locali già aggiornati, nessun download necessario');
      syncState.lastSync = new Date();
      return;
    }

    // Il cloud è più recente — scarica e applica
    console.log('[BudgetMe] Scaricamento dati dal cloud...');
    const data = await decrypt(encrypted, _encPwd, salt);
    await importAllData(data);
    syncState.lastSync = new Date();
    localStorage.setItem('lastSync', syncState.lastSync.toISOString());
    toast('✓ Dati aggiornati dal cloud', 'success');

    // Ricarica la pagina per mostrare i nuovi dati
    setTimeout(() => window.location.reload(), 1200);
  } catch(e) {
    console.error('Download error:', e);
    toast('Errore scaricamento dati', 'error');
  } finally {
    syncState.syncing = false;
    updateSyncUI();
  }
}

// ── SYNC AUTOMATICA ─────────────────────────────────────────────────────────
// Chiama questa funzione ogni volta che modifichi dati nel DB
export function scheduleSync() {
  if (!syncState.isEncReady) return;
  if (_syncTimer) clearTimeout(_syncTimer);
  // Aspetta 30 secondi dall'ultima modifica prima di sincronizzare
  _syncTimer = setTimeout(async () => {
    await uploadData();
  }, 30000);
}

// ── HELPERS ─────────────────────────────────────────────────────────────────
function getDeviceId() {
  let id = localStorage.getItem('deviceId');
  if (!id) {
    id = 'dev_' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem('deviceId', id);
  }
  return id;
}

function updateSyncUI() {
  const btn = document.getElementById('btn-sync-status');
  if (!btn) return;

  if (!syncState.isLoggedIn) {
    btn.textContent = '☁ Accedi';
    btn.style.color = 'var(--text-muted)';
  } else if (!syncState.isEncReady) {
    btn.textContent = '🔑 Sblocca';
    btn.style.color = 'var(--orange)';
  } else if (syncState.syncing) {
    btn.textContent = '↻ Sync...';
    btn.style.color = 'var(--blue)';
  } else {
    const t = syncState.lastSync
      ? syncState.lastSync.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' })
      : '—';
    btn.textContent = `✓ ${t}`;
    btn.style.color = 'var(--green)';
  }
}

export { updateSyncUI };
