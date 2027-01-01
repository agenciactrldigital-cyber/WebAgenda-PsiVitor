import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../firebase/config';
import { handleFirestoreError, OperationType } from '../firebase/errors';
import { logActivity } from './activityLogService';

export const HOLD_DURATION_MS = 30 * 60 * 1000;
const PENDING_BOOKING_STORAGE_KEY = 'psi_vitor_pending_booking_v1';

const DEFAULT_TIME_SLOTS = ['08:00', '09:00', '10:00', '14:00', '15:00', '16:00', '17:00'];

export function buildDefaultWeeklySchedule(slots = DEFAULT_TIME_SLOTS) {
  const cleanSlots = [...new Set(slots)].sort();
  return {
    '0': [],
    '1': [...cleanSlots],
    '2': [...cleanSlots],
    '3': [...cleanSlots],
    '4': [...cleanSlots],
    '5': [...cleanSlots],
    '6': [],
  };
}

/** @type {import('../types/agenda').AvailabilityConfig} */
export const DEFAULT_AVAILABILITY = {
  weeklyDays: [1, 2, 3, 4, 5],
  timeSlots: [...DEFAULT_TIME_SLOTS],
  weeklySchedule: buildDefaultWeeklySchedule(DEFAULT_TIME_SLOTS),
  dateOverrides: {},
  sessionDuration: 50,
  blockedDates: [],
  modalities: ['online'],
};

/** @type {import('../types/agenda').GroupItem[]} */
export const DEFAULT_GROUPS = [
  {
    id: 'mito-masculinidade-default',
    title: 'O Mito da Masculinidade',
    scheduleText: 'Encontros semanais · Vagas limitadas',
    platformLabel: 'Exclusivamente Online (Sala Virtual)',
    description:
      'Grupo terapêutico e vivencial no aqui e agora para homens explorarem emoções, relações, paternidade, trabalho e pressões contemporâneas — em diálogo com reflexões como Seja Homem, de JJ Bola.',
    guidelines: [
      'Intervenção psicossocial e vivencial em grupo; não substitui a psicoterapia individual.',
      'Participação com câmera aberta durante os encontros para sustentar presença e vínculo.',
      'Proibida qualquer gravação, captura de tela (print) ou registro dos encontros.',
      'Sigilo absoluto sobre tudo o que for compartilhado pelos participantes.',
      'Vedado o relato de casos clínicos de pacientes, mesmo de forma anonimizada.',
    ],
    active: true,
    isFallback: true,
  },
];

/** @type {import('../types/agenda').ClinicSettings} */
export const DEFAULT_CLINIC_SETTINGS = {
  psychologistName: 'Vitor Gomes',
  crp: 'CRP 11/20859',
  instagramHandle: '@psi.vitorgomes',
  instagramUrl: 'https://instagram.com/psi.vitorgomes',
  whatsappNumber: getWhatsAppNumber(),
  contactEmail: '',
  heroHeadline: 'Iluminar o presente para caminhar com mais leveza.',
  heroBio:
    'Sou Vitor Gomes, psicólogo clínico e Gestalt-terapeuta. Com percurso na clínica, na psicologia escolar e na filosofia, ofereço um espaço de escuta autêntica, humana e sem julgamentos — no aqui e agora — para adultos e adolescentes em atendimento exclusivamente online.',
  trajectoryText:
    'Psicólogo clínico (CRP 11/20859) com atuação na clínica, psicologia escolar e formação em filosofia — integrando rigor reflexivo e escuta sensível para adultos e adolescentes.',
  approachLabel: 'Gestalt-terapia',
  audienceLabel: 'Adultos e Adolescentes',
  modalityLabel: '100% Online',
  defaultMeetingLink: '',
  sessionFeeNote: '',
};

export function getWhatsAppNumber(overrideNumber) {
  const raw = overrideNumber || import.meta.env.VITE_WHATSAPP_NUMBER || '5588999999999';
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length >= 10 && digits.length <= 11 && !digits.startsWith('55')) {
    return `55${digits}`;
  }
  return digits;
}

export function formatFirestoreError(error) {
  const rawMessage = error?.message || '';
  if (rawMessage.startsWith('{') && rawMessage.includes('"operationType"')) {
    try {
      const parsed = JSON.parse(rawMessage);
      if (String(parsed.error || '').toLowerCase().includes('permission')) {
        return 'Permissão negada no Firestore. Verifique as regras de segurança (firestore.rules) e se sua conta está autenticada.';
      }
      return parsed.error || 'Erro ao acessar o Firestore.';
    } catch {
      // fall through
    }
  }
  const code = error?.code || '';
  if (code === 'permission-denied' || rawMessage.toLowerCase().includes('permission')) {
    return 'Permissão negada no Firestore. Verifique as regras de segurança (firestore.rules) e se sua conta está autenticada.';
  }
  if (code === 'unavailable') {
    return 'Sem conexão com o banco de dados no momento. Verifique sua internet e tente novamente.';
  }
  return rawMessage || 'Não foi possível concluir a operação no Firestore.';
}

function toOccupiedSlotDocId(date, timeSlot) {
  return `${date}_${String(timeSlot).replace(':', '-')}`;
}

export function getTodayIsoLocal() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatDatePtBr(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  const dateObj = new Date(y, m - 1, d, 12, 0, 0);
  return new Intl.DateTimeFormat('pt-BR', {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  }).format(dateObj);
}

export function formatShortDatePtBr(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  return `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
}

/**
 * @param {import('../types/agenda').AvailabilityConfig} availability
 * @param {string} dateStr
 * @returns {string[]}
 */
export function getSlotsForDate(availability, dateStr) {
  if (!availability || !dateStr) return [];
  const blocked = Array.isArray(availability.blockedDates) ? availability.blockedDates : [];
  if (blocked.includes(dateStr)) return [];

  const overrides = availability.dateOverrides || {};
  if (Array.isArray(overrides[dateStr])) {
    return [...overrides[dateStr]].sort();
  }

  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return [];
  const weekday = new Date(y, m - 1, d, 12, 0, 0).getDay();
  const weeklyDays = Array.isArray(availability.weeklyDays) ? availability.weeklyDays : [];
  if (!weeklyDays.includes(weekday)) return [];

  const weekdaySchedule = availability.weeklySchedule?.[String(weekday)];
  if (Array.isArray(weekdaySchedule)) {
    return [...new Set(weekdaySchedule)].sort();
  }

  const slots = Array.isArray(availability.timeSlots) ? availability.timeSlots : [];
  return [...slots].sort();
}

/**
 * @param {import('../types/agenda').AvailabilityConfig} availability
 * @param {string} dateStr
 * @returns {boolean}
 */
export function isDateSelectable(availability, dateStr) {
  const todayIso = getTodayIsoLocal();
  if (dateStr < todayIso) return false;
  return getSlotsForDate(availability, dateStr).length > 0;
}

/**
 * @param {string[]} slots
 * @param {string} dateStr
 * @returns {string[]}
 */
export function filterPastSlotsForToday(slots, dateStr) {
  const todayIso = getTodayIsoLocal();
  if (dateStr !== todayIso) return slots;
  const now = new Date();
  const currentMinutes = now.getHours() * 60 + now.getMinutes() + 30;
  return slots.filter((slot) => {
    const [hh, mm] = slot.split(':').map(Number);
    if (Number.isNaN(hh) || Number.isNaN(mm)) return false;
    return hh * 60 + mm > currentMinutes;
  });
}

function normalizeWeeklySchedule(rawSchedule, fallbackSlots, weeklyDays) {
  const result = {};
  for (let day = 0; day <= 6; day += 1) {
    const key = String(day);
    if (rawSchedule && Array.isArray(rawSchedule[key])) {
      result[key] = [...new Set(rawSchedule[key].map((s) => String(s).trim()).filter(Boolean))].sort();
    } else if (Array.isArray(weeklyDays) && weeklyDays.includes(day)) {
      result[key] = [...new Set(fallbackSlots)].sort();
    } else {
      result[key] = [];
    }
  }
  return result;
}

export function subscribeAvailability(onData, onError) {
  const ref = doc(db, 'availability', 'default');
  return onSnapshot(
    ref,
    (snapshot) => {
      if (!snapshot.exists()) {
        onData({ ...DEFAULT_AVAILABILITY, existsInDb: false });
        return;
      }
      const data = snapshot.data();
      const weeklyDays = Array.isArray(data.weeklyDays)
        ? data.weeklyDays
        : DEFAULT_AVAILABILITY.weeklyDays;
      const timeSlots = Array.isArray(data.timeSlots)
        ? data.timeSlots
        : DEFAULT_AVAILABILITY.timeSlots;
      const weeklySchedule = normalizeWeeklySchedule(data.weeklySchedule, timeSlots, weeklyDays);

      onData({
        weeklyDays,
        timeSlots,
        weeklySchedule,
        dateOverrides:
          data.dateOverrides && typeof data.dateOverrides === 'object' ? data.dateOverrides : {},
        sessionDuration:
          typeof data.sessionDuration === 'number'
            ? data.sessionDuration
            : DEFAULT_AVAILABILITY.sessionDuration,
        blockedDates: Array.isArray(data.blockedDates) ? data.blockedDates : [],
        modalities: ['online'],
        existsInDb: true,
      });
    },
    (error) => {
      if (onError) onError(formatFirestoreError(error));
    }
  );
}

const APPOINTMENT_STATUS_LABELS_PT = {
  pending: 'Pendente',
  confirmed: 'Confirmada',
  completed: 'Concluída',
  cancelled: 'Cancelada',
  rescheduled: 'Reagendada',
};

const WEEKDAY_NAMES_PT = [
  'domingo',
  'segunda-feira',
  'terça-feira',
  'quarta-feira',
  'quinta-feira',
  'sexta-feira',
  'sábado',
];

function weekdayNames(days) {
  return (Array.isArray(days) ? days : [])
    .map((day) => WEEKDAY_NAMES_PT[day])
    .filter(Boolean)
    .join(', ');
}

/**
 * Descreve em português o que mudou na disponibilidade, comparando o
 * documento anterior com o novo payload. Serve só para o log de
 * registro; qualquer falha aqui não pode afetar o salvamento.
 */
function describeAvailabilityChange(previous, payload) {
  const parts = [];
  try {
    const prevDays = Array.isArray(previous?.weeklyDays) ? previous.weeklyDays : null;
    if (prevDays) {
      const opened = payload.weeklyDays.filter((day) => !prevDays.includes(day));
      const closed = prevDays.filter((day) => !payload.weeklyDays.includes(day));
      if (opened.length > 0) parts.push(`abriu a agenda para ${weekdayNames(opened)}`);
      if (closed.length > 0) parts.push(`fechou a agenda para ${weekdayNames(closed)}`);
    } else if (payload.weeklyDays.length > 0) {
      parts.push(`agenda aberta para ${weekdayNames(payload.weeklyDays)}`);
    }

    const prevBlocked = Array.isArray(previous?.blockedDates) ? previous.blockedDates : [];
    const newlyBlocked = payload.blockedDates.filter((date) => !prevBlocked.includes(date));
    const unblocked = prevBlocked.filter((date) => !payload.blockedDates.includes(date));
    if (newlyBlocked.length > 0) {
      parts.push(`bloqueou ${newlyBlocked.map((d) => formatShortDatePtBr(d)).join(', ')}`);
    }
    if (unblocked.length > 0) {
      parts.push(`desbloqueou ${unblocked.map((d) => formatShortDatePtBr(d)).join(', ')}`);
    }

    const prevOverrides =
      previous?.dateOverrides && typeof previous.dateOverrides === 'object'
        ? previous.dateOverrides
        : {};
    const overrideDates = Object.keys(payload.dateOverrides || {}).sort();
    const changedOverrides = overrideDates.filter(
      (date) =>
        JSON.stringify([...(payload.dateOverrides[date] || [])].sort()) !==
        JSON.stringify([...(prevOverrides[date] || [])].sort())
    );
    const removedOverrides = Object.keys(prevOverrides).filter(
      (date) => !overrideDates.includes(date)
    );
    if (changedOverrides.length > 0) {
      parts.push(
        `ajustou horários especiais em ${changedOverrides
          .map((d) => formatShortDatePtBr(d))
          .join(', ')}`
      );
    }
    if (removedOverrides.length > 0) {
      parts.push(
        `removeu horários especiais de ${removedOverrides
          .map((d) => formatShortDatePtBr(d))
          .join(', ')}`
      );
    }

    if (
      typeof previous?.sessionDuration === 'number' &&
      previous.sessionDuration !== payload.sessionDuration
    ) {
      parts.push(
        `duração da sessão de ${previous.sessionDuration} para ${payload.sessionDuration} min`
      );
    }
  } catch {
    // Descrição do log é acessória; nunca quebra o salvamento.
  }

  if (parts.length === 0) {
    const days = weekdayNames(payload.weeklyDays);
    return days
      ? `Admin salvou a disponibilidade da agenda (dias abertos: ${days}).`
      : 'Admin salvou a disponibilidade da agenda.';
  }
  return `Admin atualizou a disponibilidade: ${parts.join('; ')}.`;
}

export async function saveAvailability(availabilityData) {
  const ref = doc(db, 'availability', 'default');
  const cleanWeeklyDays = [...new Set(availabilityData.weeklyDays)].sort((a, b) => a - b);
  const fallbackSlots = [...new Set(availabilityData.timeSlots || [])].sort();
  const normalizedSchedule = normalizeWeeklySchedule(
    availabilityData.weeklySchedule,
    fallbackSlots,
    cleanWeeklyDays
  );

  const unionSlots = new Set(fallbackSlots);
  cleanWeeklyDays.forEach((day) => {
    (normalizedSchedule[String(day)] || []).forEach((slot) => unionSlots.add(slot));
  });

  const payload = {
    weeklyDays: cleanWeeklyDays,
    timeSlots: [...unionSlots].sort(),
    weeklySchedule: normalizedSchedule,
    dateOverrides: availabilityData.dateOverrides || {},
    sessionDuration: Number(availabilityData.sessionDuration) || 50,
    blockedDates: [...new Set(availabilityData.blockedDates)].sort(),
    modalities: ['online'],
    updatedAt: serverTimestamp(),
  };
  // Leitura do estado anterior só para descrever a mudança no log.
  // Se falhar, o salvamento segue normalmente.
  let previousAvailability = null;
  try {
    const previousSnap = await getDoc(ref);
    if (previousSnap.exists()) previousAvailability = previousSnap.data();
  } catch {
    previousAvailability = null;
  }

  try {
    await setDoc(ref, payload, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'availability/default');
  }

  void logActivity({
    type: 'availability_updated',
    description: describeAvailabilityChange(previousAvailability, payload),
    actorType: 'admin',
    details: {
      weeklyDays: payload.weeklyDays,
      blockedDates: payload.blockedDates,
      overrideDates: Object.keys(payload.dateOverrides || {}).sort(),
      sessionDuration: payload.sessionDuration,
    },
  });
}

export function subscribeOccupiedSlots(onData, onError) {
  const ref = collection(db, 'occupiedSlots');
  return onSnapshot(
    ref,
    (snapshot) => {
      const set = new Set();
      snapshot.forEach((docSnap) => {
        const d = docSnap.data();
        if (d?.date && d?.timeSlot) {
          set.add(`${d.date}_${d.timeSlot}`);
        } else {
          set.add(docSnap.id.replace('-', ':'));
        }
      });
      onData(set);
    },
    (error) => {
      if (onError) onError(formatFirestoreError(error));
    }
  );
}

// --- 30-MINUTE TEMPORARY HOLD & DRAFT PERSISTENCE ---

function generateHoldToken() {
  const randomPart = Math.random().toString(36).slice(2, 12);
  const timePart = Date.now().toString(36);
  return `hold_${timePart}_${randomPart}`.slice(0, 48);
}

/**
 * @returns {import('../types/agenda').PendingBookingDraft | null}
 */
export function loadPendingBookingDraft() {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(PENDING_BOOKING_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.date || !parsed.timeSlot || !parsed.expiresAtMs) {
      window.localStorage.removeItem(PENDING_BOOKING_STORAGE_KEY);
      return null;
    }
    if (Number(parsed.expiresAtMs) <= Date.now()) {
      window.localStorage.removeItem(PENDING_BOOKING_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * @param {import('../types/agenda').PendingBookingDraft} draft
 */
export function savePendingBookingDraft(draft) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PENDING_BOOKING_STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // ignore storage quota errors
  }
}

export function clearPendingBookingDraft() {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(PENDING_BOOKING_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function subscribeSlotHolds(onData, onError) {
  const ref = collection(db, 'slotHolds');
  return onSnapshot(
    ref,
    (snapshot) => {
      /** @type {import('../types/agenda').SlotHoldRecord[]} */
      const holds = [];
      snapshot.forEach((docSnap) => {
        const d = docSnap.data();
        const expiresAtMs =
          d?.expiresAt && typeof d.expiresAt.toMillis === 'function'
            ? d.expiresAt.toMillis()
            : Number(d?.expiresAtMs || 0);
        if (d?.date && d?.timeSlot && expiresAtMs > 0) {
          holds.push({
            id: docSnap.id,
            date: d.date,
            timeSlot: d.timeSlot,
            holdToken: d.holdToken || '',
            ownerUid: d.ownerUid || '',
            expiresAtMs,
          });
        }
      });
      onData(holds);
    },
    (error) => {
      if (onError) onError(formatFirestoreError(error));
    }
  );
}

/**
 * @param {{ date: string; timeSlot: string; ownerUid?: string; existingHoldToken?: string; existingExpiresAtMs?: number }} params
 */
export async function createTemporarySlotHold({
  date,
  timeSlot,
  ownerUid = '',
  existingHoldToken = '',
  existingExpiresAtMs = 0,
}) {
  const slotId = toOccupiedSlotDocId(date, timeSlot);
  const occupiedRef = doc(db, 'occupiedSlots', slotId);
  const holdRef = doc(db, 'slotHolds', slotId);

  const occupiedSnap = await getDoc(occupiedRef);
  if (occupiedSnap.exists()) {
    throw new Error('Este horário acabou de ser ocupado. Escolha outro horário livre.');
  }

  const existingHoldSnap = await getDoc(holdRef);
  const now = Date.now();

  if (existingHoldSnap.exists()) {
    const data = existingHoldSnap.data();
    const currentExpiresMs =
      data?.expiresAt && typeof data.expiresAt.toMillis === 'function'
        ? data.expiresAt.toMillis()
        : 0;

    if (currentExpiresMs > now) {
      if (existingHoldToken && data.holdToken === existingHoldToken) {
        return {
          holdToken: existingHoldToken,
          createdAtMs: now,
          expiresAtMs: existingExpiresAtMs > now ? existingExpiresAtMs : currentExpiresMs,
        };
      }
      throw new Error(
        'Este horário está temporariamente reservado por outro paciente no momento. Escolha outro horário disponível.'
      );
    }
  }

  const holdToken = generateHoldToken();
  const expiresAtMs = now + HOLD_DURATION_MS;

  try {
    await setDoc(holdRef, {
      date,
      timeSlot,
      holdToken,
      ownerUid: ownerUid || '',
      createdAt: serverTimestamp(),
      expiresAt: Timestamp.fromMillis(expiresAtMs),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `slotHolds/${slotId}`);
  }

  return {
    holdToken,
    createdAtMs: now,
    expiresAtMs,
  };
}

export async function releaseTemporarySlotHold(date, timeSlot) {
  if (!date || !timeSlot) return;
  const slotId = toOccupiedSlotDocId(date, timeSlot);
  try {
    await deleteDoc(doc(db, 'slotHolds', slotId));
  } catch {
    // Unauthenticated holds expire automatically after 30 minutes
  }
}

// --- PATIENT PROFILE & HISTORY ---

export function subscribePatientProfile(uid, onData, onError) {
  if (!uid) {
    onData(null);
    return () => {};
  }
  const ref = doc(db, 'patients', uid);
  return onSnapshot(
    ref,
    (snapshot) => {
      if (!snapshot.exists()) {
        onData(null);
        return;
      }
      const d = snapshot.data();
      onData({
        uid: d.uid || uid,
        email: d.email || '',
        fullName: d.fullName || '',
        phone: d.phone || '',
        birthDate: d.birthDate || '',
        cityState: d.cityState || '',
        occupation: d.occupation || '',
        isMinor: Boolean(d.isMinor),
        guardianName: d.guardianName || '',
        guardianPhone: d.guardianPhone || '',
        emergencyContactName: d.emergencyContactName || '',
        emergencyContactRelation: d.emergencyContactRelation || '',
        emergencyContactPhone: d.emergencyContactPhone || '',
        reasonForTherapy: d.reasonForTherapy || '',
        hadPreviousTherapy: Boolean(d.hadPreviousTherapy),
        previousTherapyDetails: d.previousTherapyDetails || '',
        usesMedication: Boolean(d.usesMedication),
        medicationDetails: d.medicationDetails || '',
        acceptedTerms: Boolean(d.acceptedTerms),
        profileCompleted: Boolean(d.profileCompleted),
        createdAt: d.createdAt || null,
        updatedAt: d.updatedAt || null,
      });
    },
    (error) => {
      if (onError) onError(formatFirestoreError(error));
    }
  );
}

export async function savePatientProfile(uid, profileInput, isExistingProfile = false) {
  if (!uid) throw new Error('Faça login para salvar seu cadastro.');

  const payload = {
    uid,
    email: String(profileInput.email || '').trim(),
    fullName: String(profileInput.fullName || '').trim(),
    phone: String(profileInput.phone || '').trim(),
    birthDate: String(profileInput.birthDate || '').trim(),
    cityState: String(profileInput.cityState || '').trim(),
    occupation: String(profileInput.occupation || '').trim(),
    isMinor: Boolean(profileInput.isMinor),
    guardianName: profileInput.isMinor ? String(profileInput.guardianName || '').trim() : '',
    guardianPhone: profileInput.isMinor ? String(profileInput.guardianPhone || '').trim() : '',
    emergencyContactName: String(profileInput.emergencyContactName || '').trim(),
    emergencyContactRelation: String(profileInput.emergencyContactRelation || '').trim(),
    emergencyContactPhone: String(profileInput.emergencyContactPhone || '').trim(),
    reasonForTherapy: String(profileInput.reasonForTherapy || '').trim(),
    hadPreviousTherapy: Boolean(profileInput.hadPreviousTherapy),
    previousTherapyDetails: profileInput.hadPreviousTherapy
      ? String(profileInput.previousTherapyDetails || '').trim()
      : '',
    usesMedication: Boolean(profileInput.usesMedication),
    medicationDetails: profileInput.usesMedication
      ? String(profileInput.medicationDetails || '').trim()
      : '',
    acceptedTerms: Boolean(profileInput.acceptedTerms),
    profileCompleted: true,
    updatedAt: serverTimestamp(),
  };

  if (payload.fullName.length < 2) throw new Error('Informe seu nome completo.');
  if (payload.phone.length < 8) throw new Error('Informe um WhatsApp válido.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.birthDate)) throw new Error('Informe sua data de nascimento.');
  if (payload.cityState.length < 2) throw new Error('Informe sua cidade e estado.');
  if (payload.occupation.length < 2) throw new Error('Informe sua ocupação ou área de estudo.');
  if (payload.isMinor && (payload.guardianName.length < 2 || payload.guardianPhone.length < 8)) {
    throw new Error('Para menores de 18 anos, informe nome e telefone do responsável.');
  }
  if (
    payload.emergencyContactName.length < 2 ||
    payload.emergencyContactRelation.length < 2 ||
    payload.emergencyContactPhone.length < 8
  ) {
    throw new Error('Preencha os dados completos do contato de emergência.');
  }
  if (payload.reasonForTherapy.length < 3) {
    throw new Error('Descreva brevemente o que motivou sua busca pela terapia.');
  }
  if (!payload.acceptedTerms) {
    throw new Error('É necessário concordar com os termos de atendimento online e sigilo.');
  }

  const ref = doc(db, 'patients', uid);
  try {
    if (isExistingProfile) {
      await updateDoc(ref, payload);
    } else {
      await setDoc(ref, {
        ...payload,
        createdAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `patients/${uid}`);
  }

  void logActivity({
    type: 'patient_profile_saved',
    description: isExistingProfile
      ? `Paciente ${payload.fullName} atualizou o cadastro.`
      : `Paciente ${payload.fullName} concluiu o cadastro.`,
    actorType: 'patient',
    actorLabel: payload.fullName,
  });
}

export function subscribeAllPatients(onData, onError) {
  const ref = collection(db, 'patients');
  return onSnapshot(
    ref,
    (snapshot) => {
      /** @type {import('../types/agenda').PatientProfile[]} */
      const list = [];
      snapshot.forEach((docSnap) => {
        const d = docSnap.data();
        list.push({
          uid: d.uid || docSnap.id,
          email: d.email || '',
          fullName: d.fullName || '',
          phone: d.phone || '',
          birthDate: d.birthDate || '',
          cityState: d.cityState || '',
          occupation: d.occupation || '',
          isMinor: Boolean(d.isMinor),
          guardianName: d.guardianName || '',
          guardianPhone: d.guardianPhone || '',
          emergencyContactName: d.emergencyContactName || '',
          emergencyContactRelation: d.emergencyContactRelation || '',
          emergencyContactPhone: d.emergencyContactPhone || '',
          reasonForTherapy: d.reasonForTherapy || '',
          hadPreviousTherapy: Boolean(d.hadPreviousTherapy),
          previousTherapyDetails: d.previousTherapyDetails || '',
          usesMedication: Boolean(d.usesMedication),
          medicationDetails: d.medicationDetails || '',
          acceptedTerms: Boolean(d.acceptedTerms),
          profileCompleted: Boolean(d.profileCompleted),
          createdAt: d.createdAt || null,
          updatedAt: d.updatedAt || null,
        });
      });
      list.sort((a, b) => a.fullName.localeCompare(b.fullName, 'pt-BR'));
      onData(list);
    },
    (error) => {
      if (onError) onError(formatFirestoreError(error));
    }
  );
}

export function subscribePatientAppointments(uid, onData, onError) {
  if (!uid) {
    onData([]);
    return () => {};
  }
  const q = query(collection(db, 'appointments'), where('patientUid', '==', uid));
  return onSnapshot(
    q,
    (snapshot) => {
      /** @type {import('../types/agenda').AppointmentRecord[]} */
      const list = [];
      snapshot.forEach((docSnap) => {
        const d = docSnap.data();
        list.push({
          id: docSnap.id,
          date: d.date || '',
          timeSlot: d.timeSlot || '',
          modality: d.modality || 'online',
          patientUid: d.patientUid || '',
          patientName: d.patientName || '',
          patientContact: d.patientContact || '',
          notes: d.notes || '',
          meetingLink: d.meetingLink || '',
          status: d.status || 'pending',
          createdAt: d.createdAt || null,
          updatedAt: d.updatedAt || null,
        });
      });
      list.sort((a, b) => {
        if (a.date !== b.date) return b.date.localeCompare(a.date);
        return b.timeSlot.localeCompare(a.timeSlot);
      });
      onData(list);
    },
    (error) => {
      if (onError) onError(formatFirestoreError(error));
    }
  );
}

export async function createAppointmentRequest({
  date,
  timeSlot,
  patientUid,
  patientName,
  patientContact,
  notes,
}) {
  const cleanName = String(patientName || '').trim();
  const cleanContact = String(patientContact || '').trim();
  const cleanNotes = String(notes || '').trim();

  if (!patientUid) {
    throw new Error('Faça login para registrar seu agendamento.');
  }
  if (!date || !timeSlot) {
    throw new Error('Selecione uma data e um horário livre antes de continuar.');
  }
  if (cleanName.length < 2) {
    throw new Error('Informe seu nome para podermos registrar a solicitação.');
  }
  if (cleanContact.length < 6) {
    throw new Error('Informe um WhatsApp ou e-mail válido para contato.');
  }

  const batch = writeBatch(db);
  const appointmentRef = doc(collection(db, 'appointments'));
  const slotId = toOccupiedSlotDocId(date, timeSlot);
  const slotRef = doc(db, 'occupiedSlots', slotId);
  const holdRef = doc(db, 'slotHolds', slotId);

  batch.set(appointmentRef, {
    date,
    timeSlot,
    modality: 'online',
    patientUid,
    patientName: cleanName,
    patientContact: cleanContact,
    notes: cleanNotes,
    status: 'pending',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  batch.set(slotRef, {
    date,
    timeSlot,
    createdAt: serverTimestamp(),
  });

  batch.delete(holdRef);

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'appointments');
  }

  void logActivity({
    type: 'appointment_created',
    description: `Paciente ${cleanName} agendou horário para ${formatShortDatePtBr(date)} às ${timeSlot}.`,
    actorType: 'patient',
    actorLabel: cleanName,
    details: { appointmentId: appointmentRef.id, date, timeSlot },
  });

  return {
    id: appointmentRef.id,
    date,
    timeSlot,
    modality: 'online',
    patientUid,
    patientName: cleanName,
    patientContact: cleanContact,
    notes: cleanNotes,
    status: 'pending',
  };
}

export function subscribeAppointments(onData, onError) {
  const q = query(collection(db, 'appointments'), orderBy('date', 'asc'));
  return onSnapshot(
    q,
    (snapshot) => {
      const list = [];
      snapshot.forEach((docSnap) => {
        const d = docSnap.data();
        list.push({
          id: docSnap.id,
          date: d.date || '',
          timeSlot: d.timeSlot || '',
          modality: d.modality || 'online',
          patientUid: d.patientUid || '',
          patientName: d.patientName || '',
          patientContact: d.patientContact || '',
          notes: d.notes || '',
          meetingLink: d.meetingLink || '',
          status: d.status || 'pending',
          createdAt: d.createdAt || null,
          updatedAt: d.updatedAt || null,
        });
      });
      list.sort((a, b) => {
        if (a.date !== b.date) return a.date.localeCompare(b.date);
        return a.timeSlot.localeCompare(b.timeSlot);
      });
      onData(list);
    },
    (error) => {
      if (onError) onError(formatFirestoreError(error));
    }
  );
}

export async function updateAppointmentStatus(appointment, nextStatus, meetingLink) {
  const batch = writeBatch(db);
  const appointmentRef = doc(db, 'appointments', appointment.id);
  const slotRef = doc(db, 'occupiedSlots', toOccupiedSlotDocId(appointment.date, appointment.timeSlot));

  const updateFields = {
    status: nextStatus,
    updatedAt: serverTimestamp(),
  };
  if (meetingLink !== undefined) {
    updateFields.meetingLink = String(meetingLink || '').trim();
  }

  batch.update(appointmentRef, updateFields);

  if (nextStatus === 'cancelled' || nextStatus === 'rescheduled') {
    batch.delete(slotRef);
  } else {
    batch.set(slotRef, {
      date: appointment.date,
      timeSlot: appointment.timeSlot,
      createdAt: serverTimestamp(),
    });
  }

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `appointments/${appointment.id}`);
  }

  const statusLabel = APPOINTMENT_STATUS_LABELS_PT[nextStatus] || nextStatus;
  const previousLabel =
    APPOINTMENT_STATUS_LABELS_PT[appointment.status] || appointment.status || '';
  void logActivity({
    type: 'appointment_status_changed',
    description:
      `Admin alterou o agendamento de ${appointment.patientName || 'paciente'} ` +
      `(${formatShortDatePtBr(appointment.date)} às ${appointment.timeSlot})` +
      `${previousLabel ? ` de ${previousLabel}` : ''} para ${statusLabel}` +
      `${meetingLink !== undefined ? ', com atualização do link da sala' : ''}.`,
    actorType: 'admin',
    details: {
      appointmentId: appointment.id,
      date: appointment.date,
      timeSlot: appointment.timeSlot,
      fromStatus: appointment.status || '',
      toStatus: nextStatus,
    },
  });
}

export async function updateAppointmentMeetingLink(appointmentId, meetingLink) {
  const ref = doc(db, 'appointments', appointmentId);
  try {
    await updateDoc(ref, {
      meetingLink: String(meetingLink || '').trim(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `appointments/${appointmentId}`);
  }

  void logActivity({
    type: 'meeting_link_updated',
    description: 'Admin atualizou o link da sala virtual de um agendamento.',
    actorType: 'admin',
    details: { appointmentId },
  });
}

export async function deleteAppointment(appointment) {
  const batch = writeBatch(db);
  batch.delete(doc(db, 'appointments', appointment.id));
  batch.delete(doc(db, 'occupiedSlots', toOccupiedSlotDocId(appointment.date, appointment.timeSlot)));
  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `appointments/${appointment.id}`);
  }

  void logActivity({
    type: 'appointment_deleted',
    description:
      `Admin removeu o agendamento de ${appointment.patientName || 'paciente'} ` +
      `(${formatShortDatePtBr(appointment.date)} às ${appointment.timeSlot}) e liberou o horário.`,
    actorType: 'admin',
    details: {
      appointmentId: appointment.id,
      date: appointment.date,
      timeSlot: appointment.timeSlot,
    },
  });
}

export function subscribeGroups(onData, onError) {
  const ref = collection(db, 'groups');
  return onSnapshot(
    ref,
    (snapshot) => {
      const list = [];
      snapshot.forEach((docSnap) => {
        const d = docSnap.data();
        list.push({
          id: docSnap.id,
          title: d.title || '',
          scheduleText: d.scheduleText || '',
          platformLabel: d.platformLabel || 'Exclusivamente Online (Sala Virtual)',
          description: d.description || '',
          guidelines: Array.isArray(d.guidelines) ? d.guidelines : [],
          active: Boolean(d.active),
        });
      });
      onData(list);
    },
    (error) => {
      if (onError) onError(formatFirestoreError(error));
    }
  );
}

export async function saveGroup(group) {
  const payload = {
    title: String(group.title || '').trim(),
    scheduleText: String(group.scheduleText || '').trim(),
    platformLabel: String(group.platformLabel || 'Exclusivamente Online (Sala Virtual)').trim(),
    description: String(group.description || '').trim(),
    guidelines: Array.isArray(group.guidelines)
      ? group.guidelines.map((g) => String(g).trim()).filter(Boolean)
      : [],
    active: Boolean(group.active),
  };

  if (!payload.title) {
    throw new Error('Informe o nome do grupo ou encontro.');
  }

  try {
    if (group.id && !group.isFallback) {
      await setDoc(doc(db, 'groups', group.id), payload, { merge: true });
      void logActivity({
        type: 'group_saved',
        description: `Admin atualizou o grupo "${payload.title}" (${payload.active ? 'ativo' : 'oculto'}).`,
        actorType: 'admin',
        details: { groupId: group.id, active: payload.active },
      });
      return group.id;
    }

    const created = await addDoc(collection(db, 'groups'), payload);
    void logActivity({
      type: 'group_saved',
      description: `Admin criou o grupo "${payload.title}" (${payload.active ? 'ativo' : 'oculto'}).`,
      actorType: 'admin',
      details: { groupId: created.id, active: payload.active },
    });
    return created.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'groups');
  }
}

export async function deleteGroup(groupId) {
  let groupTitle = '';
  try {
    const snap = await getDoc(doc(db, 'groups', groupId));
    if (snap.exists()) groupTitle = String(snap.data()?.title || '');
  } catch {
    groupTitle = '';
  }
  await deleteDoc(doc(db, 'groups', groupId));
  void logActivity({
    type: 'group_deleted',
    description: groupTitle
      ? `Admin removeu o grupo "${groupTitle}".`
      : 'Admin removeu um grupo.',
    actorType: 'admin',
    details: { groupId },
  });
}

export function subscribeClinicSettings(onData, onError) {
  const ref = doc(db, 'settings', 'clinic');
  return onSnapshot(
    ref,
    (snapshot) => {
      if (!snapshot.exists()) {
        onData({ ...DEFAULT_CLINIC_SETTINGS, existsInDb: false });
        return;
      }
      const d = snapshot.data();
      onData({
        psychologistName: d.psychologistName || DEFAULT_CLINIC_SETTINGS.psychologistName,
        crp: d.crp || DEFAULT_CLINIC_SETTINGS.crp,
        instagramHandle: d.instagramHandle ?? DEFAULT_CLINIC_SETTINGS.instagramHandle,
        instagramUrl: d.instagramUrl ?? DEFAULT_CLINIC_SETTINGS.instagramUrl,
        whatsappNumber: d.whatsappNumber || DEFAULT_CLINIC_SETTINGS.whatsappNumber,
        contactEmail: d.contactEmail || '',
        heroHeadline: d.heroHeadline || DEFAULT_CLINIC_SETTINGS.heroHeadline,
        heroBio: d.heroBio || DEFAULT_CLINIC_SETTINGS.heroBio,
        trajectoryText: d.trajectoryText || DEFAULT_CLINIC_SETTINGS.trajectoryText,
        approachLabel: d.approachLabel || DEFAULT_CLINIC_SETTINGS.approachLabel,
        audienceLabel: d.audienceLabel || DEFAULT_CLINIC_SETTINGS.audienceLabel,
        modalityLabel: d.modalityLabel || DEFAULT_CLINIC_SETTINGS.modalityLabel,
        defaultMeetingLink: d.defaultMeetingLink || '',
        sessionFeeNote: d.sessionFeeNote || '',
        existsInDb: true,
      });
    },
    (error) => {
      if (onError) onError(formatFirestoreError(error));
    }
  );
}

export async function saveClinicSettings(settingsData) {
  const psychologistName = String(settingsData.psychologistName || '').trim();
  const crp = String(settingsData.crp || '').trim();
  const cleanWhatsapp = getWhatsAppNumber(settingsData.whatsappNumber);

  if (psychologistName.length < 2) {
    throw new Error('Informe o nome do psicólogo.');
  }
  if (crp.length < 2) {
    throw new Error('Informe o registro profissional (CRP).');
  }
  if (cleanWhatsapp.length < 8) {
    throw new Error('Informe um número de WhatsApp válido com DDD.');
  }

  const payload = {
    psychologistName,
    crp,
    instagramHandle: String(settingsData.instagramHandle || '').trim(),
    instagramUrl: String(settingsData.instagramUrl || '').trim(),
    whatsappNumber: cleanWhatsapp,
    contactEmail: String(settingsData.contactEmail || '').trim(),
    heroHeadline: String(settingsData.heroHeadline || '').trim(),
    heroBio: String(settingsData.heroBio || '').trim(),
    trajectoryText: String(settingsData.trajectoryText || '').trim(),
    approachLabel: String(settingsData.approachLabel || '').trim(),
    audienceLabel: String(settingsData.audienceLabel || '').trim(),
    modalityLabel: String(settingsData.modalityLabel || '').trim(),
    defaultMeetingLink: String(settingsData.defaultMeetingLink || '').trim(),
    sessionFeeNote: String(settingsData.sessionFeeNote || '').trim(),
    updatedAt: serverTimestamp(),
  };

  try {
    await setDoc(doc(db, 'settings', 'clinic'), payload, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'settings/clinic');
  }

  void logActivity({
    type: 'clinic_settings_updated',
    description: 'Admin atualizou as configurações do psicólogo e do atendimento.',
    actorType: 'admin',
  });
}

export async function seedInitialFirestoreData() {
  await saveAvailability(DEFAULT_AVAILABILITY);
  await saveClinicSettings(DEFAULT_CLINIC_SETTINGS);
  const firstGroup = DEFAULT_GROUPS[0];
  await addDoc(collection(db, 'groups'), {
    title: firstGroup.title,
    scheduleText: firstGroup.scheduleText,
    platformLabel: firstGroup.platformLabel,
    description: firstGroup.description,
    guidelines: firstGroup.guidelines,
    active: true,
  });
}

export function buildPatientWhatsAppUrl(appointment, sessionDuration = 50, clinicSettings) {
  const phone = getWhatsAppNumber(clinicSettings?.whatsappNumber);
  const psyName = clinicSettings?.psychologistName || DEFAULT_CLINIC_SETTINGS.psychologistName;
  const formattedDate = formatShortDatePtBr(appointment.date);
  const message = `Olá, ${psyName}! Acabei de enviar uma solicitação de psicoterapia online pelo site.\n\nNome: ${appointment.patientName}\nData: ${formattedDate}\nHorário: ${appointment.timeSlot} (${sessionDuration} min)\nModalidade: Online\n\nFico no aguardo da confirmação.`;
  return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
}

export function buildPsychologistWhatsAppConfirmUrl(
  appointment,
  sessionDuration = 50,
  clinicSettings
) {
  const digits = String(appointment.patientContact || '').replace(/\D/g, '');
  const normalizedPhone = digits.length >= 10 && digits.length <= 11 ? `55${digits}` : digits;
  const formattedDate = formatShortDatePtBr(appointment.date);
  const psyName = clinicSettings?.psychologistName || DEFAULT_CLINIC_SETTINGS.psychologistName;
  const crp = clinicSettings?.crp || DEFAULT_CLINIC_SETTINGS.crp;
  const effectiveLink = appointment.meetingLink || clinicSettings?.defaultMeetingLink || '';
  const linkInfo = effectiveLink
    ? `\nLink da sala virtual: ${effectiveLink}`
    : '\nAntes do nosso encontro, enviarei o link da sala virtual por aqui e na sua Área do Paciente.';
  const message = `Olá, ${appointment.patientName}! Aqui é o psicólogo ${psyName} (${crp}).\n\nSeu horário de psicoterapia online está confirmado para ${formattedDate} às ${appointment.timeSlot} (duração de ${sessionDuration} min).${linkInfo}\n\nAté breve!`;
  if (normalizedPhone.length >= 12) {
    return `https://wa.me/${normalizedPhone}?text=${encodeURIComponent(message)}`;
  }
  return `https://wa.me/?text=${encodeURIComponent(message)}`;
}

export function buildGroupWhatsAppUrl(
  groupTitle = 'O Mito da Masculinidade',
  clinicSettings
) {
  const phone = getWhatsAppNumber(clinicSettings?.whatsappNumber);
  const psyName = clinicSettings?.psychologistName || DEFAULT_CLINIC_SETTINGS.psychologistName;
  const message = `Olá, ${psyName}! Gostaria de saber mais e manifestar interesse no grupo terapêutico online "${groupTitle}".`;
  return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
}
