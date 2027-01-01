import {
  addDoc,
  collection,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
} from 'firebase/firestore';
import { auth, db } from '../firebase/config';

/**
 * Log de registro de atividades da web agenda.
 *
 * Princípio central: registrar NUNCA pode quebrar a ação principal.
 * logActivity é "fire-and-forget": qualquer falha (rede, regra do
 * Firestore ainda não publicada, usuário deslogado) é engolida aqui
 * dentro e jamais propaga erro para agendamento, abertura de agenda
 * ou qualquer outra operação.
 *
 * Os registros vivem na coleção `activityLogs`, separada de todo o
 * resto. Leitura é restrita ao admin pelas regras do Firestore
 * (ver firestore.rules); escrita exige usuário autenticado e o
 * actorUid precisa ser o próprio usuário.
 */

export const ACTIVITY_EVENT_LABELS = {
  appointment_created: 'Agendamento criado',
  appointment_status_changed: 'Status de agendamento alterado',
  appointment_deleted: 'Agendamento removido',
  meeting_link_updated: 'Link da sala atualizado',
  availability_updated: 'Disponibilidade da agenda alterada',
  group_saved: 'Grupo salvo',
  group_deleted: 'Grupo removido',
  clinic_settings_updated: 'Configurações atualizadas',
  patient_registered: 'Paciente cadastrado',
  patient_profile_saved: 'Cadastro de paciente salvo',
  admin_login: 'Login do admin',
  admin_logout: 'Logout do admin',
};

const VALID_EVENT_TYPES = new Set(Object.keys(ACTIVITY_EVENT_LABELS));
const VALID_ACTOR_TYPES = new Set(['admin', 'patient', 'system']);

function cleanText(value, maxLength) {
  return String(value || '').trim().slice(0, maxLength);
}

/**
 * Mantém apenas valores simples e seguros nos detalhes: nada de
 * objetos profundos, funções ou dados sensíveis acidentais.
 */
function sanitizeDetails(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const clean = {};
  for (const [key, value] of Object.entries(details).slice(0, 20)) {
    if (typeof value === 'string') {
      clean[key] = value.slice(0, 300);
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      clean[key] = value;
    } else if (typeof value === 'boolean') {
      clean[key] = value;
    } else if (Array.isArray(value)) {
      clean[key] = value
        .filter((item) => ['string', 'number', 'boolean'].includes(typeof item))
        .slice(0, 60)
        .map((item) => (typeof item === 'string' ? item.slice(0, 120) : item));
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

/**
 * Registra um evento no log. Nunca lança erro.
 *
 * @param {{ type: string, description: string, actorType?: string,
 *           actorLabel?: string, details?: Record<string, unknown> }} event
 * @returns {Promise<void>} resolve sempre, mesmo se o registro falhar
 */
export async function logActivity({ type, description, actorType, actorLabel, details } = {}) {
  try {
    const user = auth.currentUser;
    // Sem usuário autenticado as regras recusam a escrita; nem tenta.
    if (!user || !VALID_EVENT_TYPES.has(type)) return;

    const cleanDescription = cleanText(description, 500);
    if (!cleanDescription) return;

    const payload = {
      type,
      description: cleanDescription,
      actorType: VALID_ACTOR_TYPES.has(actorType) ? actorType : 'system',
      actorUid: user.uid,
      createdAt: serverTimestamp(),
    };

    const cleanLabel = cleanText(actorLabel || user.email || '', 160);
    if (cleanLabel) payload.actorLabel = cleanLabel;

    const cleanDetails = sanitizeDetails(details);
    if (cleanDetails) payload.details = cleanDetails;

    await addDoc(collection(db, 'activityLogs'), payload);
  } catch (error) {
    // Falha de log nunca pode afetar a operação principal.
    console.warn('[activity-log] Não foi possível registrar a atividade.', error?.code || '');
  }
}

/**
 * Assina os registros mais recentes do log (uso exclusivo do painel
 * admin; as regras do Firestore restringem a leitura ao psicólogo).
 *
 * @param {(logs: import('../types/agenda').ActivityLogRecord[]) => void} onData
 * @param {(message: string) => void} [onError]
 * @param {number} [maxItems]
 * @returns {() => void} função para cancelar a assinatura
 */
export function subscribeActivityLogs(onData, onError, maxItems = 200) {
  const q = query(
    collection(db, 'activityLogs'),
    orderBy('createdAt', 'desc'),
    limit(maxItems)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const list = [];
      snapshot.forEach((docSnap) => {
        const d = docSnap.data();
        const createdAtMs =
          d?.createdAt && typeof d.createdAt.toMillis === 'function'
            ? d.createdAt.toMillis()
            : null;
        list.push({
          id: docSnap.id,
          type: d.type || '',
          description: d.description || '',
          actorType: d.actorType || 'system',
          actorLabel: d.actorLabel || '',
          details: d.details && typeof d.details === 'object' ? d.details : null,
          createdAtMs,
        });
      });
      onData(list);
    },
    (error) => {
      if (onError) {
        onError(
          error?.code === 'permission-denied'
            ? 'Sem permissão para ler o log. Verifique se as regras atualizadas do Firestore (firestore.rules) já foram publicadas.'
            : 'Não foi possível carregar o log de registro agora.'
        );
      }
    }
  );
}
