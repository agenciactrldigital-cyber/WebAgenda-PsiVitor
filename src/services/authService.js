import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  getRedirectResult,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  updateProfile,
} from 'firebase/auth';
import { auth, googleProvider } from '../firebase/config';
import { logActivity } from './activityLogService';

const DEFAULT_ALLOWED_EMAILS = [
  'agenciactrldigital@gmail.com',
  'psi.josevitorgf@gmail.com',
  'psi.vitorgomes@gmail.com',
];

export function getAuthorizedEmails() {
  const raw = import.meta.env.VITE_PSYCHOLOGIST_EMAILS;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
  }
  return DEFAULT_ALLOWED_EMAILS;
}

export function isAuthorizedPsychologist(user) {
  if (!user || !user.email) return false;
  const email = user.email.trim().toLowerCase();
  const allowed = getAuthorizedEmails();
  return allowed.includes(email);
}

export function formatAuthError(error) {
  const code = error?.code || '';
  const message = String(error?.message || '');
  // Extensões/bloqueadores podem sobrescrever window.open e quebrar o popup
  // do Firebase ("window.open is not a function"). O login com Google usa
  // redirecionamento, que não depende de window.open; se esse erro antigo
  // aparecer de algum cache, mostramos uma orientação clara.
  if (message.includes('window.open is not a function')) {
    return 'O navegador bloqueou a janela de login do Google. Atualize a página e tente novamente, ou entre com e-mail e senha.';
  }
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'E-mail ou senha incorretos. Verifique os dados e tente novamente.';
    case 'auth/email-already-in-use':
      return 'Este e-mail já possui cadastro. Clique em "Já tenho conta" para entrar.';
    case 'auth/weak-password':
      return 'A senha deve ter pelo menos 6 caracteres.';
    case 'auth/invalid-email':
      return 'Informe um endereço de e-mail válido.';
    case 'auth/popup-closed-by-user':
      return 'A janela de login com Google foi fechada antes da conclusão.';
    case 'auth/popup-blocked':
      return 'O navegador bloqueou a janela do Google. Permita pop-ups para este site e tente novamente.';
    case 'auth/unauthorized-domain':
      return 'Este domínio ainda não foi autorizado no Firebase Authentication (Authentication → Settings → Authorized domains).';
    case 'auth/operation-not-allowed':
      return 'O login por E-mail/Senha ainda não foi ativado no console do Firebase Authentication. Use o login com Google ou ative o provedor no console.';
    case 'auth/too-many-requests':
      return 'Muitas tentativas seguidas. Aguarde alguns instantes antes de tentar novamente.';
    default:
      return error?.message || 'Não foi possível concluir o acesso. Tente novamente.';
  }
}

export async function loginWithEmail(email, password) {
  const credential = await signInWithEmailAndPassword(auth, email.trim(), password);
  if (!isAuthorizedPsychologist(credential.user)) {
    await signOut(auth);
    throw new Error('Este e-mail não possui permissão para acessar a área do psicólogo.');
  }
  void logActivity({
    type: 'admin_login',
    description: `Admin entrou no painel (${credential.user.email || 'e-mail/senha'}).`,
    actorType: 'admin',
    actorLabel: credential.user.email || '',
    details: { method: 'email' },
  });
  return credential.user;
}

// Login com Google por redirecionamento (sem popup): signInWithPopup depende
// de window.open, que extensões/bloqueadores podem sobrescrever e gerar
// "window.open is not a function". O redirect volta para a mesma rota
// (/admin, /paciente etc.) e o onAuthStateChanged conclui a entrada;
// a autorização do psicólogo é conferida no App e em processGoogleRedirectResult.
async function googleSignIn() {
  // Popup primeiro: não depende de storage de terceiros. Se extensões
  // quebrarem window.open ou o popup for bloqueado, cai para redirect,
  // que agora funciona com authDomain na mesma origem (proxy /__/auth).
  try {
    const credential = await signInWithPopup(auth, googleProvider);
    return credential.user;
  } catch (error) {
    const code = error?.code || '';
    const message = String(error?.message || '');
    if (
      code === 'auth/popup-blocked' ||
      code === 'auth/operation-not-supported-in-this-environment' ||
      message.includes('window.open is not a function')
    ) {
      await signInWithRedirect(auth, googleProvider);
      return null;
    }
    throw error;
  }
}

export async function loginWithGoogle() {
  const user = await googleSignIn();
  if (user && isAuthorizedPsychologist(user)) {
    void logActivity({
      type: 'admin_login',
      description: `Admin entrou no painel (${user.email || 'Google'}).`,
      actorType: 'admin',
      actorLabel: user.email || '',
      details: { method: 'google' },
    });
  }
  return user;
}

export async function processGoogleRedirectResult() {
  const credential = await getRedirectResult(auth);
  if (!credential) return null;
  if (!isAuthorizedPsychologist(credential.user)) {
    // Não desloga aqui: a mesma sessão pode ser de paciente. O App mostra o
    // aviso de conta não autorizada na rota /admin.
    return credential.user;
  }
  void logActivity({
    type: 'admin_login',
    description: `Admin entrou no painel (${credential.user.email || 'Google'}).`,
    actorType: 'admin',
    actorLabel: credential.user.email || '',
    details: { method: 'google-redirect' },
  });
  return credential.user;
}

export async function registerPatientWithEmail(email, password, fullName) {
  const cleanEmail = String(email || '').trim();
  const cleanName = String(fullName || '').trim();
  const credential = await createUserWithEmailAndPassword(auth, cleanEmail, password);
  if (cleanName) {
    await updateProfile(credential.user, { displayName: cleanName }).catch(() => {});
  }
  sendEmailVerification(credential.user).catch(() => {});
  void logActivity({
    type: 'patient_registered',
    description: cleanName
      ? `Novo paciente se cadastrou: ${cleanName}.`
      : 'Novo paciente se cadastrou.',
    actorType: 'patient',
    actorLabel: cleanName,
  });
  return credential.user;
}

export async function loginPatientWithEmail(email, password) {
  const credential = await signInWithEmailAndPassword(auth, String(email || '').trim(), password);
  return credential.user;
}

export async function loginPatientWithGoogle() {
  return googleSignIn();
}

export async function logoutPsychologist() {
  // Registra a saída antes de deslogar, mas com teto de espera curto:
  // o log nunca pode travar o logout.
  try {
    await Promise.race([
      logActivity({
        type: 'admin_logout',
        description: `Admin saiu do painel (${auth.currentUser?.email || 'sessão admin'}).`,
        actorType: 'admin',
        actorLabel: auth.currentUser?.email || '',
      }),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
  } catch {
    // logActivity já não lança; isto é só uma segunda trava.
  }
  await signOut(auth);
}

export async function logoutUser() {
  await signOut(auth);
}

export function subscribeToAuthChanges(callback) {
  return onAuthStateChanged(auth, callback);
}
