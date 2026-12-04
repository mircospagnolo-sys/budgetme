/* BudgetMe — sync.js
   Sincronizzazione con Firebase Firestore.
   I dati vengono cifrati PRIMA di lasciare il dispositivo.

   Allineamento: all'avvio, quando l'app torna in primo piano e prima di ogni upload
   si controlla il cloud. Il confronto non usa gli orologi dei dispositivi: ogni dispositivo
   ricorda la "versione" del cloud con cui si è sincronizzato per l'ultima volta.
   - cloud cambiato da un altro dispositivo, nessuna modifica locale in attesa → scarica
   - modifiche locali in attesa, cloud invariato                               → carica
   - modifiche da entrambe le parti                                            → chiede quali tenere
     (non si possono unire) e, se scegli il cloud, scarica prima un backup di sicurezza. */

import { encrypt, decrypt, generateSalt, hashPassword, verifyPassword } from './crypto.js';
import { exportAllData, importAllData } from './db.js';
import { downloadBackup } from './backup.js';
import { toast } from './utils.js';

// ── STATO SINCRONIZZAZIONE ─────────────────────────────────────────────────
let _db      = null;  // Firestore instance
let _auth    = null;  // Firebase Auth instance
let _user    = null;  // Utente corrente
let _encPwd  = null;  // Password di cifratura (in memoria; sul dispositivo solo se "Ricorda")
let _syncTimer = null;
let _conflitto = false;         // c'è una scelta in sospeso tra questo dispositivo e il cloud
let _inAllineamento = false;    // un controllo è già in corso
let _ultimaModifica = 0;        // istante dell'ultima modifica locale
let _ultimoControllo = 0;       // istante dell'ultimo controllo del cloud
let _visibilitaAttiva = false;

// Chiavi in localStorage
const K_DA_CARICARE    = 'bm_da_caricare';     // modifiche locali non ancora caricate
const K_VERSIONE_CLOUD = 'bm_versione_cloud';  // updatedAt del cloud all'ultima sincronizzazione

// Annulla il caricamento programmato tra 30 secondi (quando non serve più)
function annullaTimer() {
  if (_syncTimer) { clearTimeout(_syncTimer); _syncTimer = null; }
}

function leggiLastSync() {
  const ls = localStorage.getItem('lastSync');
  return ls ? new Date(ls) : null;
}

export const syncState = {
  isLoggedIn:  false,
  isEncReady:  false,
  lastSync:    leggiLastSync(),
  syncing:     false,
  userId:      null,
};

const docDati = () => _db.collection('users').doc(_user.uid).collection('data').doc('backup');
const docMeta = () => _db.collection('users').doc(_user.uid).collection('meta').doc('encryption');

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
      // App già sbloccata (password ricordata o ripresa dopo un ricaricamento): controlla il cloud
      if (syncState.isEncReady) setTimeout(() => allinea('avvio'), 600);
    } else {
      _user = null;
      _encPwd = null;
      _conflitto = false;
      syncState.isLoggedIn  = false;
      syncState.isEncReady  = false;
      syncState.userId = null;
      document.dispatchEvent(new CustomEvent('auth:loggedout'));
    }
    updateSyncUI();
  });

  // Quando l'app torna in primo piano (sul telefono succede di continuo), controlla il cloud
  if (!_visibilitaAttiva) {
    _visibilitaAttiva = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (!syncState.isEncReady) return;
      if (Date.now() - _ultimoControllo < 60000) return;   // al massimo una volta al minuto
      allinea('ripresa');
    });
  }
}

// Password di cifratura salvata sul dispositivo:
//   sessionStorage '_bm_enc'         → dura finché l'app resta aperta (ricarica compresa)
//   localStorage   '_bm_enc_ricorda' → resta anche dopo aver chiuso l'app ("Ricorda su questo dispositivo")
// Al login si riprende quella che c'è, solo se è ancora quella giusta. Non scarica dati dal cloud.
async function ripristinaSblocco() {
  const salvata = sessionStorage.getItem('_bm_enc') || localStorage.getItem('_bm_enc_ricorda');
  if (!salvata || !_user) return;
  try {
    const meta = await docMeta().get();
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
    // Dice perché l'accesso non è riuscito (il codice resta anche nella console)
    const motivi = {
      'auth/unauthorized-domain':      'indirizzo non autorizzato in Firebase',
      'auth/popup-blocked':            'finestra di accesso bloccata dal browser',
      'auth/popup-closed-by-user':     'finestra di accesso chiusa prima del termine',
      'auth/cancelled-popup-request':  'finestra di accesso già aperta',
      'auth/network-request-failed':   'connessione assente',
      'auth/web-storage-unsupported':  'il browser blocca la memoria del sito',
      'auth/operation-not-supported-in-this-environment': 'browser non supportato per questo accesso'
    };
    toast('Accesso non riuscito: ' + (motivi[e.code] || e.code || e.message), 'error');
    alert('Accesso con Google non riuscito.\n\nCodice: ' + (e.code || 'sconosciuto') + '\n' + (motivi[e.code] || e.message || ''));
  }
}

export async function logout() {
  _encPwd = null;
  _conflitto = false;
  annullaTimer();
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
    const doc = await docMeta().get();
    return doc.exists;
  } catch { return false; }
}

// Prima configurazione: imposta password e carica i dati locali cifrati
export async function setupEncryption(password, ricorda = false) {
  if (!_user) throw new Error('Non autenticato');
  const salt        = generateSalt();
  const verifyToken = await hashPassword(password, salt);

  await docMeta().set({ salt, verifyToken, createdAt: new Date().toISOString() });

  _encPwd = password;
  syncState.isEncReady = true;
  sessionStorage.setItem('_bm_enc', password);
  impostaRicorda(ricorda);

  // Prima sync: carica i dati locali su Firestore (sostituisce quello che c'era)
  await uploadData(true);
  toast('Sincronizzazione configurata', 'success');
  updateSyncUI();
}

// Login con password esistente
export async function unlockWithPassword(password, ricorda = false) {
  if (!_user) throw new Error('Non autenticato');
  const meta = await docMeta().get();

  if (!meta.exists) throw new Error('Cifratura non configurata');
  const { salt, verifyToken } = meta.data();

  const ok = await verifyPassword(password, salt, verifyToken);
  if (!ok) throw new Error('Password errata');

  _encPwd = password;
  syncState.isEncReady = true;
  // Salva in sessionStorage per sopravvivere al reload (si cancella alla chiusura dell'app)
  sessionStorage.setItem('_bm_enc', password);
  impostaRicorda(ricorda);

  // Allinea questo dispositivo al cloud
  await allinea('sblocco');
  toast('Sincronizzazione attiva', 'success');
  updateSyncUI();
  return true;
}

// ── CONFRONTO CON IL CLOUD ──────────────────────────────────────────────────
// → { stato: 'senza_cloud' | 'allineato' | 'cloud_nuovo', backup, updatedAt }
async function statoCloud() {
  const backup = await docDati().get();
  if (!backup.exists) return { stato: 'senza_cloud' };
  const { updatedAt } = backup.data();

  let versione = localStorage.getItem(K_VERSIONE_CLOUD);
  if (!versione) {
    // Dispositivo già sincronizzato prima di questa versione: vale l'ora dell'ultima sincronizzazione
    const ls = localStorage.getItem('lastSync');
    if (ls && updatedAt && new Date(updatedAt).getTime() <= new Date(ls).getTime()) {
      localStorage.setItem(K_VERSIONE_CLOUD, updatedAt);
      versione = updatedAt;
    }
  }
  return { stato: (versione && versione === updatedAt) ? 'allineato' : 'cloud_nuovo', backup, updatedAt };
}

// Allinea questo dispositivo al cloud. `motivo`: avvio | ripresa | sblocco | upload | manuale
export async function allinea(motivo = 'avvio') {
  if (!_user || !_encPwd || syncState.syncing || _inAllineamento) return;
  _inAllineamento = true;
  _ultimoControllo = Date.now();
  try {
    const c = await statoCloud();
    const daCaricare = !!localStorage.getItem(K_DA_CARICARE);
    const primaVolta = !localStorage.getItem(K_VERSIONE_CLOUD) && !localStorage.getItem('lastSync');

    if (c.stato === 'senza_cloud') {
      _conflitto = false;
      if (daCaricare || primaVolta) await uploadData(true);
    } else if (c.stato === 'allineato') {
      _conflitto = false;
      if (daCaricare) await uploadData(true);          // cloud invariato: si può caricare
    } else if (!daCaricare || primaVolta) {
      await scaricaDalCloud(c.backup);                  // nessuna modifica locale: si scarica
    } else {
      await risolviConflitto(c);                        // modifiche da entrambe le parti
    }
  } catch (e) {
    console.error('Allineamento (' + motivo + '):', e);
    toast('Errore sincronizzazione', 'error');
  } finally {
    _inAllineamento = false;
    updateSyncUI();
  }
}

async function risolviConflitto(c) {
  _conflitto = true;
  annullaTimer();
  updateSyncUI();
  const scelta = await chiediConflitto({ cloud: c.updatedAt, locale: localStorage.getItem('lastSync') });
  if (scelta === 'cloud') {
    // Prima un backup di sicurezza dei dati di questo dispositivo
    if ((await downloadBackup()) === false) {            // solo un errore esplicito ferma la procedura
      toast('Backup non riuscito: nessun dato è stato cambiato', 'error');
      return;
    }
    await scaricaDalCloud(c.backup);
  } else if (scelta === 'locale') {
    await uploadData(true);
  }
  // 'dopo': resta in sospeso, questo dispositivo non carica nulla finché non scegli
}

function chiediConflitto({ cloud, locale }) {
  return new Promise(resolve => {
    document.getElementById('modal-conflitto')?.remove();
    const fmt = iso => iso
      ? new Date(iso).toLocaleString('it-IT', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      : 'mai';
    const NOTA = 'font-size:0.75rem;color:var(--text-muted);margin:4px 0 14px;line-height:1.4';
    const modal = document.createElement('div');
    modal.id = 'modal-conflitto';
    modal.className = 'modal-overlay hidden';
    modal.style.zIndex = '600';
    modal.innerHTML = `
      <div class="modal">
        <div class="modal-header">
          <h2 class="modal-title">Dati diversi tra dispositivo e cloud</h2>
        </div>
        <p style="font-size:0.85rem;color:var(--text-sub);line-height:1.5;margin-bottom:16px">
          Su questo dispositivo ci sono modifiche non ancora caricate, e nel cloud ci sono dati più recenti
          (aggiornati il <strong>${fmt(cloud)}</strong>; ultima sincronizzazione di questo dispositivo: ${fmt(locale)}).
          Non si possono unire: scegli quali tenere.
        </p>
        <button class="btn btn-primary btn-full" data-scelta="cloud">Tieni i dati del cloud</button>
        <div style="${NOTA}">Le modifiche di questo dispositivo andranno perse. Prima scarico un backup di sicurezza.</div>
        <button class="btn btn-ghost btn-full" data-scelta="locale">Tieni i dati di questo dispositivo</button>
        <div style="${NOTA}">Sovrascrive il cloud: le modifiche fatte su altri dispositivi andranno perse.</div>
        <button class="btn btn-ghost btn-full" data-scelta="dopo">Decidi dopo</button>
        <div style="${NOTA}">Non cambia nulla ora. Finché non scegli, questo dispositivo non carica niente.</div>
      </div>`;
    document.body.appendChild(modal);
    const chiudi = scelta => { modal.classList.remove('open'); setTimeout(() => modal.remove(), 250); resolve(scelta); };
    modal.querySelectorAll('[data-scelta]').forEach(b =>
      b.addEventListener('click', () => chiudi(b.dataset.scelta)));
    modal.classList.remove('hidden');
    requestAnimationFrame(() => modal.classList.add('open'));
  });
}

// ── DOWNLOAD (Firestore → locale) ───────────────────────────────────────────
async function scaricaDalCloud(backup) {
  try {
    syncState.syncing = true;
    updateSyncUI();

    const { salt } = (await docMeta().get()).data();
    const { encrypted, updatedAt } = backup.data();

    console.log('[BudgetMe] Scaricamento dati dal cloud...');
    const data = await decrypt(encrypted, _encPwd, salt);
    await importAllData(data);

    localStorage.setItem(K_VERSIONE_CLOUD, updatedAt);
    syncState.lastSync = new Date();
    localStorage.setItem('lastSync', syncState.lastSync.toISOString());
    localStorage.removeItem(K_DA_CARICARE);
    _conflitto = false;
    annullaTimer();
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

// Mantenuta per compatibilità: ora è un allineamento completo
export async function downloadData() {
  await allinea('manuale');
}

// ── UPLOAD (locale → Firestore) ─────────────────────────────────────────────
// Senza `forza`, prima controlla che nessun altro dispositivo abbia caricato nel frattempo:
// se il cloud è cambiato, non lo sovrascrive e passa dall'allineamento.
export async function uploadData(forza = false) {
  if (!_user || !_encPwd) return;
  if (syncState.syncing) return;

  if (!forza) {
    if (_conflitto) {
      toast('Dati diversi tra dispositivo e cloud: scegli quali tenere', 'error');
      await allinea('manuale');
      return;
    }
    try {
      const c = await statoCloud();
      if (c.stato === 'cloud_nuovo') { await allinea('upload'); return; }
    } catch (e) {
      console.error('Controllo cloud:', e);
      toast('Errore sincronizzazione', 'error');
      return;
    }
  }

  const inizio = Date.now();
  try {
    syncState.syncing = true;
    updateSyncUI();

    const { salt } = (await docMeta().get()).data();
    const data      = await exportAllData();
    const encrypted = await encrypt(data, _encPwd, salt);
    const updatedAt = new Date().toISOString();

    await docDati().set({
      encrypted,
      updatedAt,
      deviceId:    getDeviceId(),
      version:     data.version
    });

    localStorage.setItem(K_VERSIONE_CLOUD, updatedAt);
    syncState.lastSync = new Date();
    localStorage.setItem('lastSync', syncState.lastSync.toISOString());
    // Se nel frattempo è cambiato qualcosa, resta "da caricare"
    if (_ultimaModifica <= inizio) { localStorage.removeItem(K_DA_CARICARE); annullaTimer(); }
    _conflitto = false;
    toast('✓ Dati sincronizzati', 'success');
  } catch(e) {
    console.error('Upload error:', e);
    toast('Errore sincronizzazione', 'error');
  } finally {
    syncState.syncing = false;
    updateSyncUI();
  }
}

// ── SYNC AUTOMATICA ─────────────────────────────────────────────────────────
// Chiamata da db.js a ogni modifica dei dati
export function scheduleSync() {
  localStorage.setItem(K_DA_CARICARE, '1');          // segna le modifiche, anche prima dello sblocco
  _ultimaModifica = Date.now();
  if (!syncState.isEncReady) return;
  updateSyncUI();
  if (_conflitto) return;                            // finché non scegli, non si carica nulla
  annullaTimer();
  // Aspetta 30 secondi dall'ultima modifica prima di sincronizzare
  _syncTimer = setTimeout(async () => {
    _syncTimer = null;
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
  } else if (_conflitto) {
    btn.textContent = '⚠ Conflitto';
    btn.style.color = 'var(--red)';
  } else if (localStorage.getItem(K_DA_CARICARE)) {
    btn.textContent = '⬆ Da caricare';
    btn.style.color = 'var(--orange)';
  } else {
    const t = syncState.lastSync
      ? syncState.lastSync.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' })
      : '—';
    btn.textContent = `✓ ${t}`;
    btn.style.color = 'var(--green)';
  }
}

export { updateSyncUI };
