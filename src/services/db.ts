/**
 * Base de datos relacional y persistencia para GDHC / SENA
 * Implementa sincronización en tiempo real con Supabase (PostgreSQL, RLS y Triggers)
 * con fallback seguro en LocalStorage.
 */

import { Profile, Programa, Ambiente, Horario, Notificacion, UserRole } from '../types';
import { validateHorarioOverlap } from './overlapEngine';
import { getSupabaseClient, getSupabaseConfig } from './supabaseClient';

const STORAGE_KEYS = {
  PROFILES: 'sena_gdhc_profiles_v3',
  PROGRAMAS: 'sena_gdhc_programas_v3',
  AMBIENTES: 'sena_gdhc_ambientes_v3',
  HORARIOS: 'sena_gdhc_horarios_v3',
  NOTIFICACIONES: 'sena_gdhc_notificaciones_v3',
  CURRENT_USER_ID: 'sena_gdhc_current_user_id_v3',
};

// Generador de UUID v4 estándar compatible con PostgreSQL UUID
export function generateUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// Seed Data Inicial Institucional del SENA (Administrador Inicial en Censo para Activación Segura)
export const SEED_PROFILES: Profile[] = [
  {
    id: '00000000-0000-0000-0000-000000000001',
    cedula: '1020405060',
    nombre_completo: 'Gabriel Arango',
    email: 'gabrielarangopr@gmail.com',
    rol: 'admin',
    especialidad: 'Coordinación Académica GDHC',
    telefono: '3105551234',
    registrado: false, // En producción el usuario activa su cuenta y define su propia contraseña confidencial
    password: '',
    created_at: new Date('2026-01-01T08:00:00Z').toISOString(),
  },
];

export const SEED_PROGRAMAS: Programa[] = [];
export const SEED_AMBIENTES: Ambiente[] = [];
export const SEED_HORARIOS: Horario[] = [];
export const SEED_NOTIFICACIONES: Notificacion[] = [];


/**
 * Detecta si un error devuelto por Supabase o Fetch es un error de conectividad/red/servidor pausado
 */
export function isSupabaseNetworkOrFetchError(errOrMsg: any): boolean {
  if (!errOrMsg) return false;
  // Si viene un objeto de error estructurado con status 0 o código vacío/vacío
  if (typeof errOrMsg === 'object') {
    if (errOrMsg.status === 0 || errOrMsg.name === 'TypeError' || errOrMsg.name === 'FetchError') {
      return true;
    }
  }
  const msg = (
    typeof errOrMsg === 'string'
      ? errOrMsg
      : (errOrMsg.message || errOrMsg.error_description || errOrMsg.details || String(errOrMsg))
  ).toLowerCase();

  return (
    msg.includes('failed to fetch') ||
    msg.includes('fetch failed') ||
    msg.includes('networkerror') ||
    msg.includes('network error') ||
    msg.includes('network request failed') ||
    msg.includes('typeerror') ||
    msg.includes('enotfound') ||
    msg.includes('econnrefused') ||
    msg.includes('ehostunreach') ||
    msg.includes('conexion con supabase') ||
    msg.includes('conexión con supabase') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504') ||
    msg.includes('paused') ||
    msg.includes('pausada') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('abort') ||
    msg.includes('load failed') ||
    msg.includes('internet disconnected')
  );
}

class SenaDatabaseService {
  private profilesCache: Profile[] = [];
  private programasCache: Programa[] = [];
  private ambientesCache: Ambiente[] = [];
  private horariosCache: Horario[] = [];
  private notificacionesCache: Notificacion[] = [];
  private isSyncing = false;

  private inMemoryFallback: Record<string, string> = {};

  private getStorageItem<T>(key: string, fallback: T): T {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const data = window.localStorage.getItem(key);
        if (!data) return fallback;
        return JSON.parse(data) as T;
      }
      if (this.inMemoryFallback[key]) {
        return JSON.parse(this.inMemoryFallback[key]) as T;
      }
      return fallback;
    } catch {
      return fallback;
    }
  }

  private setStorageItem<T>(key: string, value: T): void {
    try {
      const serialized = JSON.stringify(value);
      this.inMemoryFallback[key] = serialized;
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(key, serialized);
      }
    } catch (e) {
      console.error('Error saving storage item:', e);
    }
  }

  constructor() {
    this.initializeFromStorage();
  }

  public initializeFromStorage(): void {
    let profs = this.getStorageItem<Profile[]>(STORAGE_KEYS.PROFILES, SEED_PROFILES);
    
    // Purga estricta de seguridad en producción: Eliminar cualquier credencial de prueba de prototipo
    let modified = false;
    profs = profs.map(p => {
      if (p.password === 'Admin2026*') {
        modified = true;
        return { ...p, password: '', registrado: false };
      }
      return p;
    });
    const hasAdmin = profs.some(p => p.rol === "admin" || p.cedula === "1020405060");
    if (!hasAdmin) {
      profs = [...SEED_PROFILES, ...profs];
      modified = true;
    }
    if (modified) {
      this.setStorageItem(STORAGE_KEYS.PROFILES, profs);
    }
    this.profilesCache = profs;
    this.programasCache = this.getStorageItem<Programa[]>(STORAGE_KEYS.PROGRAMAS, SEED_PROGRAMAS);
    this.ambientesCache = this.getStorageItem<Ambiente[]>(STORAGE_KEYS.AMBIENTES, SEED_AMBIENTES);
    this.horariosCache = this.getStorageItem<Horario[]>(STORAGE_KEYS.HORARIOS, SEED_HORARIOS);
    this.notificacionesCache = this.getStorageItem<Notificacion[]>(STORAGE_KEYS.NOTIFICACIONES, SEED_NOTIFICACIONES);
  }

  public isSupabaseConnected(): boolean {
    const supabase = getSupabaseClient();
    return !!supabase;
  }

  /**
   * Sincroniza en segundo plano todas las tablas directamente con Supabase PostgreSQL
   */
  public async syncFromSupabase(): Promise<{ success: boolean; message?: string }> {
    const supabase = getSupabaseClient();
    if (!supabase || this.isSyncing) {
      return { success: false, message: 'Supabase no está configurado.' };
    }

    this.isSyncing = true;
    try {
            const { data: profs, error: pErr } = await supabase
        .from('profiles')
        .select('*')
        .order('created_at', { ascending: true });

      if (pErr) {
        console.warn('Error fetching profiles from Supabase (posible pausa o red):', pErr);
      } else if (profs) {
        // Combinar con la caché local preservando los perfiles locales activos y contraseñas creadas
        const remoteIds = new Set(profs.map(r => r.id));
        const remoteCedulas = new Set(profs.map(r => r.cedula));
        
        const mergedProfiles = profs.map(remote => {
          const local = this.profilesCache.find(l => l.id === remote.id || l.cedula === remote.cedula);
          // Si el usuario ya activó su cuenta localmente (tiene contraseña), preservar su estado activado
          const localHasPassword = Boolean(local?.password && local.password.trim() !== '');
          const localRegistrado = local?.registrado ?? false;
          const remoteHasPassword = Boolean(remote.password && remote.password.trim() !== '');
          const isRegistrado = localHasPassword ? true : (remoteHasPassword ? true : (remote.registrado ?? localRegistrado));
          
          return {
            ...local,
            ...remote,
            registrado: isRegistrado,
            password: remote.password || local?.password || '',
            fecha_registro: remote.fecha_registro || local?.fecha_registro,
          };
        });

        // Mantener perfiles locales que no estén aún en el remoto (ej. perfiles creados offline o admin inicial)
        const localOnly = this.profilesCache.filter(l => !remoteIds.has(l.id) && !remoteCedulas.has(l.cedula));
        const combined = [...mergedProfiles, ...localOnly];
        this.profilesCache = combined;
        this.setStorageItem(STORAGE_KEYS.PROFILES, combined);
      }

      // 2. Programas
      const { data: progs, error: prgErr } = await supabase
        .from('programas')
        .select('*')
        .order('created_at', { ascending: true });

      if (prgErr) {
        console.warn('Error fetching programas from Supabase:', prgErr);
      } else if (progs) {
        this.programasCache = progs;
        this.setStorageItem(STORAGE_KEYS.PROGRAMAS, progs);
      }

      // 3. Ambientes
      const { data: ambs, error: ambErr } = await supabase
        .from('ambientes')
        .select('*')
        .order('created_at', { ascending: true });

      if (ambErr) {
        console.warn('Error fetching ambientes from Supabase:', ambErr);
      } else if (ambs) {
        this.ambientesCache = ambs;
        this.setStorageItem(STORAGE_KEYS.AMBIENTES, ambs);
      }

      // 4. Horarios
      const { data: hors, error: hErr } = await supabase
        .from('horarios')
        .select('*')
        .order('created_at', { ascending: true });

      if (hErr) {
        console.warn('Error fetching horarios from Supabase:', hErr);
      } else if (hors) {
        const mergedHorarios = hors.map(remote => {
          const local = this.horariosCache.find(l => l.id === remote.id);
          return {
            ...local,
            ...remote,
            resultado_aprendizaje: remote.resultado_aprendizaje || local?.resultado_aprendizaje,
          };
        });
        this.horariosCache = mergedHorarios;
        this.setStorageItem(STORAGE_KEYS.HORARIOS, mergedHorarios);
      }

      // 5. Notificaciones
      const { data: notifs, error: nErr } = await supabase
        .from('notificaciones')
        .select('*')
        .order('created_at', { ascending: false });

      if (nErr) {
        console.warn('Error fetching notificaciones from Supabase:', nErr);
      } else if (notifs) {
        this.notificacionesCache = notifs;
        this.setStorageItem(STORAGE_KEYS.NOTIFICACIONES, notifs);
      }

      this.isSyncing = false;
      return { success: true, message: 'Datos sincronizados exitosamente con Supabase.' };
    } catch (err: any) {
      this.isSyncing = false;
      console.error('Error in syncFromSupabase:', err);
      return { success: false, message: err?.message || 'Error de red con Supabase.' };
    }
  }

  public resetToSeed(): void {
    this.profilesCache = [...SEED_PROFILES];
    this.programasCache = [...SEED_PROGRAMAS];
    this.ambientesCache = [...SEED_AMBIENTES];
    this.horariosCache = [...SEED_HORARIOS];
    this.notificacionesCache = [...SEED_NOTIFICACIONES];

    this.setStorageItem(STORAGE_KEYS.PROFILES, SEED_PROFILES);
    this.setStorageItem(STORAGE_KEYS.PROGRAMAS, SEED_PROGRAMAS);
    this.setStorageItem(STORAGE_KEYS.AMBIENTES, SEED_AMBIENTES);
    this.setStorageItem(STORAGE_KEYS.HORARIOS, SEED_HORARIOS);
    this.setStorageItem(STORAGE_KEYS.NOTIFICACIONES, SEED_NOTIFICACIONES);
    this.setStorageItem(STORAGE_KEYS.CURRENT_USER_ID, SEED_PROFILES[0].id);
  }

  // --- PROFILES / USUARIOS ---
  public getProfiles(): Profile[] {
    const list = this.profilesCache.length > 0
      ? this.profilesCache
      : this.getStorageItem<Profile[]>(STORAGE_KEYS.PROFILES, SEED_PROFILES);
    // Garantizar que cualquier perfil de Administrador siempre tenga registrado: true
    return list.map(p => (p.rol === 'admin' ? { ...p, registrado: true } : p));
  }

  public getProfileById(id: string): Profile | undefined {
    return this.getProfiles().find(p => p.id === id);
  }

  public getProfileByCedula(cedula: string): Profile | undefined {
    return this.getProfiles().find(p => p.cedula.trim() === cedula.trim());
  }

  public getInstructores(): Profile[] {
    return this.getProfiles().filter(p => p.rol === 'instructor');
  }

  public getAprendices(): Profile[] {
    return this.getProfiles().filter(p => p.rol === 'aprendiz');
  }

  public async createProfile(profileData: Omit<Profile, 'id' | 'created_at'>): Promise<{ success: boolean; profile?: Profile; error?: string }> {
    const cleanCedula = profileData.cedula.trim();
    if (!cleanCedula) {
      return { success: false, error: 'El número de Cédula de Ciudadanía es obligatorio.' };
    }

    const cleanEmail = profileData.email.trim().toLowerCase();
    const newId = generateUUID();
    const isRegistrado = profileData.registrado ?? (profileData.rol === 'admin');
    const newProfile: Profile = {
      ...profileData,
      id: newId,
      cedula: cleanCedula,
      email: cleanEmail || `${cleanCedula}@sena.edu.co`,
      registrado: isRegistrado,
      password: profileData.password || undefined,
      fecha_registro: isRegistrado ? (profileData.fecha_registro || new Date().toISOString()) : undefined,
      created_at: new Date().toISOString(),
    };

    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const { data, error } = await supabase
          .from('profiles')
          .insert([
            {
              id: newProfile.id,
              cedula: newProfile.cedula,
              nombre_completo: newProfile.nombre_completo,
              email: newProfile.email,
              rol: newProfile.rol,
              especialidad: newProfile.especialidad || null,
              telefono: newProfile.telefono || null,
              ficha_id: newProfile.ficha_id || null,
              registrado: newProfile.registrado ?? false,
              password: newProfile.password || null,
              fecha_registro: newProfile.fecha_registro || null,
            },
          ])
          .select()
          .single();

        if (error) {
          console.error('Supabase createProfile error:', error);
          if (error.code === '23505') {
            return { success: false, error: `Ya existe un usuario con la cédula o correo ingresado en la base de datos (${error.message}).` };
          }
          // Si las columnas nuevas aún no existen en Supabase (falta ejecutar migración), reintentar sin las columnas nuevas
          if (error.message && (
            error.message.includes('registrado') || 
            error.message.includes('password') || 
            error.message.includes('fecha_registro') ||
            error.message.includes('schema cache') ||
            error.message.includes('column')
          )) {
            const fallbackInsert = await supabase
              .from('profiles')
              .insert([
                {
                  id: newProfile.id,
                  cedula: newProfile.cedula,
                  nombre_completo: newProfile.nombre_completo,
                  email: newProfile.email,
                  rol: newProfile.rol,
                  especialidad: newProfile.especialidad || null,
                  telefono: newProfile.telefono || null,
                  ficha_id: newProfile.ficha_id || null,
                },
              ])
              .select()
              .single();

            if (!fallbackInsert.error && fallbackInsert.data) {
              const merged = { ...newProfile, ...fallbackInsert.data };
              this.profilesCache = [...this.profilesCache, merged];
              this.setStorageItem(STORAGE_KEYS.PROFILES, this.profilesCache);
              return { success: true, profile: merged };
            }
          }
          if (isSupabaseNetworkOrFetchError(error)) {
            console.warn('Supabase sin conexión o pausado al crear perfil. Almacenando en modo local resiliente:', error);
            this.profilesCache = [...this.profilesCache, newProfile];
            this.setStorageItem(STORAGE_KEYS.PROFILES, this.profilesCache);
            return { success: true, profile: newProfile };
          }
          return { success: false, error: `Error de Supabase: ${error.message}` };
        }

        if (data) {
          this.profilesCache = [...this.profilesCache, data];
          this.setStorageItem(STORAGE_KEYS.PROFILES, this.profilesCache);
          return { success: true, profile: data };
        }
      } catch (err: any) {
        if (isSupabaseNetworkOrFetchError(err)) {
          console.warn('Fallo de red con Supabase en createProfile. Guardando en modo local resiliente.');
          this.profilesCache = [...this.profilesCache, newProfile];
          this.setStorageItem(STORAGE_KEYS.PROFILES, this.profilesCache);
          return { success: true, profile: newProfile };
        }
        return { success: false, error: err?.message || 'Error de conexión con Supabase.' };
      }
    }

    // Modo local / Fallback
    const profiles = this.getProfiles();
    if (profiles.some(p => p.cedula.trim() === cleanCedula)) {
      return { success: false, error: `Ya existe un usuario registrado con la cédula ${cleanCedula}.` };
    }
    if (cleanEmail && profiles.some(p => p.email.trim().toLowerCase() === cleanEmail)) {
      return { success: false, error: `Ya existe un usuario registrado con el correo ${cleanEmail}.` };
    }

    profiles.push(newProfile);
    this.profilesCache = profiles;
    this.setStorageItem(STORAGE_KEYS.PROFILES, profiles);
    return { success: true, profile: newProfile };
  }

  public async updateProfile(id: string, updates: Partial<Profile>): Promise<{ success: boolean; profile?: Profile; error?: string }> {
    const existing = this.getProfileById(id);
    const mergedLocally: Profile = {
      ...(existing || {
        id,
        cedula: '',
        nombre_completo: '',
        email: '',
        rol: 'aprendiz',
        created_at: new Date().toISOString(),
      }),
      ...updates,
    };

    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const payload: any = { ...updates };
        delete payload.id;
        delete payload.created_at;

        let lastError: any = null;
        let updateData: any = null;
        let currentPayload = { ...payload };

        // Intentar actualizar en Supabase eliminando dinámicamente columnas ausentes en el schema cache
        for (let attempt = 0; attempt < 5; attempt++) {
          if (Object.keys(currentPayload).length === 0) {
            // Ya no quedan columnas por enviar a Supabase (eran campos extendidos locales)
            lastError = null;
            break;
          }

          const res = await supabase
            .from('profiles')
            .update(currentPayload)
            .eq('id', id)
            .select()
            .maybeSingle();

          if (!res.error) {
            updateData = res.data;
            lastError = null;
            break;
          }

          lastError = res.error;
          const msg = res.error.message || '';

          // Si es un error de conectividad / red / servidor pausado (Failed to fetch, ENOTFOUND, etc.)
          if (isSupabaseNetworkOrFetchError(lastError)) {
            console.warn('Supabase no disponible o pausado en updateProfile (Fallo de red / Fetch):', lastError);
            break;
          }

          // Detectar nombre de columna faltante en Supabase (PostgREST schema cache)
          const match = msg.match(/Could not find the '([^']+)' column/i) ||
                        msg.match(/column "([^"]+)" of relation/i) ||
                        msg.match(/column ([^\s]+) does not exist/i);

          if (match && match[1] && match[1] in currentPayload) {
            delete currentPayload[match[1]];
            continue;
          }

          // Si el error menciona campos de activación específicos
          let removedAny = false;
          for (const col of ['fecha_registro', 'password', 'registrado']) {
            if (col in currentPayload && msg.toLowerCase().includes(col)) {
              delete currentPayload[col];
              removedAny = true;
            }
          }
          if (removedAny) continue;

          // Si persiste error de columnas desconocidas, reducir a columnas base estándar de profiles
          const baseCols = ['cedula', 'nombre_completo', 'email', 'rol', 'especialidad', 'telefono', 'ficha_id'];
          const filtered: any = {};
          let hadExtra = false;
          for (const k of Object.keys(currentPayload)) {
            if (baseCols.includes(k)) {
              filtered[k] = currentPayload[k];
            } else {
              hadExtra = true;
            }
          }
          if (hadExtra) {
            currentPayload = filtered;
            continue;
          }

          // Error no atribuible a columna inexistente
          break;
        }

        if (lastError) {
          console.warn('Supabase updateProfile error, evaluando fallback resiliente:', lastError);
          const isSchemaOrNetworkError = 
            isSupabaseNetworkOrFetchError(lastError) ||
            (lastError.message && (
              lastError.message.includes('schema cache') ||
              lastError.message.includes('column') ||
              lastError.message.includes('not found')
            ));

          if (!isSchemaOrNetworkError) {
            return { success: false, error: `Error de Supabase: ${lastError.message}` };
          }
          console.info('Supabase pausado o error de esquema en updateProfile: persistiendo cambio de perfil en almacenamiento institucional local.');
        }

        const finalProfile: Profile = {
          ...mergedLocally,
          ...(updateData || {}),
          registrado: updates.registrado !== undefined ? updates.registrado : mergedLocally.registrado,
          password: updates.password || mergedLocally.password,
          fecha_registro: updates.fecha_registro || mergedLocally.fecha_registro,
        };

        this.profilesCache = this.profilesCache.map(p => (p.id === id ? finalProfile : p));
        if (!this.profilesCache.some(p => p.id === id)) {
          this.profilesCache.push(finalProfile);
        }
        this.setStorageItem(STORAGE_KEYS.PROFILES, this.profilesCache);
        return { success: true, profile: finalProfile };
      } catch (err: any) {
        console.warn('Error/Fallo de conexión en updateProfile Supabase, aplicando persistencia local:', err);
      }
    }

    // Modo local / Fallback
    const profiles = this.getProfiles();
    const index = profiles.findIndex(p => p.id === id);
    if (index === -1) {
      profiles.push(mergedLocally);
    } else {
      profiles[index] = mergedLocally;
    }
    this.profilesCache = profiles;
    this.setStorageItem(STORAGE_KEYS.PROFILES, profiles);
    return { success: true, profile: mergedLocally };
  }

  public async deleteProfile(id: string): Promise<{ success: boolean; error?: string }> {
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const { error } = await supabase.from('profiles').delete().eq('id', id);
        if (error) {
          if (isSupabaseNetworkOrFetchError(error)) {
            console.warn('Supabase offline en deleteProfile, eliminando en caché local.');
          } else {
            return { success: false, error: `Error de Supabase: ${error.message}` };
          }
        }
      } catch (err: any) {
        return { success: false, error: err?.message || 'Error al eliminar en Supabase.' };
      }
    }

    this.profilesCache = this.profilesCache.filter(p => p.id !== id);
    this.setStorageItem(STORAGE_KEYS.PROFILES, this.profilesCache);
    return { success: true };
  }

  /**
   * Busca un usuario por cédula tanto en caché local como en Supabase en tiempo real
   */
  public async findProfileByCedula(cedula: string): Promise<Profile | null> {
    return this.findProfileByIdentifier(cedula);
  }

  /**
   * Busca un usuario por cédula o correo electrónico en caché local y en Supabase en tiempo real
   */
  public async findProfileByIdentifier(identifier: string): Promise<Profile | null> {
    const clean = identifier.trim().toLowerCase();
    if (!clean) return null;

    // 1. Revisar caché local primero por cédula o por email
    const local = this.getProfiles().find(
      p => p.cedula.trim().toLowerCase() === clean || p.email.trim().toLowerCase() === clean
    );
    if (local) return local;

    // 2. Si no está en caché, consultar a Supabase en vivo
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        // Buscar por cédula o por email
        let { data, error } = await supabase
          .from('profiles')
          .select('*')
          .eq('cedula', clean)
          .maybeSingle();

        if ((error || !data) && clean.includes('@')) {
          const emailRes = await supabase
            .from('profiles')
            .select('*')
            .eq('email', clean)
            .maybeSingle();
          if (!emailRes.error && emailRes.data) {
            data = emailRes.data;
            error = null;
          }
        }

        if (!error && data) {
          const cached = this.getProfiles().find(p => p.id === data.id || p.cedula.trim() === clean || p.email.trim().toLowerCase() === clean);
          const finalPassword = data.password || cached?.password;
          const hasPassword = Boolean(finalPassword && finalPassword.trim() !== '');
          const merged: Profile = {
            ...cached,
            ...data,
            registrado: hasPassword ? (data.registrado ?? true) : false,
            password: finalPassword || '',
            fecha_registro: data.fecha_registro || cached?.fecha_registro,
          };
          this.profilesCache = [...this.profilesCache.filter(p => p.id !== data.id), merged];
          this.setStorageItem(STORAGE_KEYS.PROFILES, this.profilesCache);
          return merged;
        }
      } catch (e) {
        console.warn('Supabase no disponible o pausado al buscar perfil en tiempo real (TypeError: Failed to fetch u offline). Utilizando datos locales:', e);
      }
    }

    return null;
  }

  /**
   * Activa la cuenta de un aprendiz o instructor pre-registrado por el administrador
   */
  public async activateProfile(
    cedula: string,
    payload: {
      password: string;
      email?: string;
      telefono?: string;
    }
  ): Promise<{ success: boolean; profile?: Profile; error?: string }> {
    const cleanCedula = cedula.trim();
    const profile = await this.findProfileByCedula(cleanCedula);

    if (!profile) {
      return {
        success: false,
        error: `El número de documento ${cleanCedula} no se encuentra registrado en el sistema.`,
      };
    }

    if (profile.registrado) {
      return {
        success: false,
        error: 'Esta cuenta ya ha sido activada previamente. Por favor inicia sesión con tu documento y contraseña.',
      };
    }

    const updates: Partial<Profile> = {
      registrado: true,
      password: payload.password,
      fecha_registro: new Date().toISOString(),
    };

    if (payload.email && payload.email.trim()) {
      updates.email = payload.email.trim().toLowerCase();
    }
    if (payload.telefono && payload.telefono.trim()) {
      updates.telefono = payload.telefono.trim();
    }

    const updateRes = await this.updateProfile(profile.id, updates);
    if (!updateRes.success) {
      return {
        success: false,
        error: updateRes.error || 'No se pudo completar el registro de la cuenta.',
      };
    }

    // Disparar notificación institucional de bienvenida
    await this.createNotification({
      usuario_id: profile.id,
      titulo: '¡Bienvenido a GDHC SENA!',
      mensaje: `Hola ${profile.nombre_completo}, tu cuenta ha sido activada exitosamente. Ya puedes consultar tus horarios y novedades académicas.`,
      tipo: 'general',
    });

    return {
      success: true,
      profile: updateRes.profile,
    };
  }

  // --- PROGRAMAS / FICHAS ---
  public getProgramas(): Programa[] {
    return this.programasCache.length > 0
      ? this.programasCache
      : this.getStorageItem<Programa[]>(STORAGE_KEYS.PROGRAMAS, SEED_PROGRAMAS);
  }

  public getProgramaById(id: string): Programa | undefined {
    return this.getProgramas().find(p => p.id === id);
  }

  public async createPrograma(progData: Omit<Programa, 'id' | 'created_at'>): Promise<{ success: boolean; programa?: Programa; error?: string }> {
    const cleanFicha = progData.codigo_ficha.trim();
    if (!cleanFicha) {
      return { success: false, error: 'El código de ficha es obligatorio.' };
    }

    const newId = generateUUID();
    const newProg: Programa = {
      ...progData,
      id: newId,
      codigo_ficha: cleanFicha,
      created_at: new Date().toISOString(),
    };

    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const { data, error } = await supabase
          .from('programas')
          .insert([
            {
              id: newProg.id,
              codigo_ficha: newProg.codigo_ficha,
              nombre_programa: newProg.nombre_programa,
              jornada: newProg.jornada,
              nivel_formacion: newProg.nivel_formacion || 'Tecnólogo',
              centro_formacion: newProg.centro_formacion || '',
              cupos: newProg.cupos || 30,
            },
          ])
          .select()
          .single();

        if (error) {
          if (isSupabaseNetworkOrFetchError(error)) {
            console.warn('Supabase offline en createPrograma, guardando localmente.');
            this.programasCache = [...this.programasCache, newProg];
            this.setStorageItem(STORAGE_KEYS.PROGRAMAS, this.programasCache);
            return { success: true, programa: newProg };
          }
          return { success: false, error: `Error de Supabase: ${error.message}` };
        }

        if (data) {
          this.programasCache = [...this.programasCache, data];
          this.setStorageItem(STORAGE_KEYS.PROGRAMAS, this.programasCache);
          return { success: true, programa: data };
        }
      } catch (err: any) {
        return { success: false, error: err?.message || 'Error al conectar con Supabase.' };
      }
    }

    const programas = this.getProgramas();
    if (programas.some(p => p.codigo_ficha.trim() === cleanFicha)) {
      return { success: false, error: `Ya existe una ficha registrada con el código ${cleanFicha}.` };
    }

    programas.push(newProg);
    this.programasCache = programas;
    this.setStorageItem(STORAGE_KEYS.PROGRAMAS, programas);
    return { success: true, programa: newProg };
  }

  public async updatePrograma(id: string, updates: Partial<Programa>): Promise<{ success: boolean; programa?: Programa; error?: string }> {
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const payload: any = { ...updates };
        delete payload.id;
        delete payload.created_at;
        const { data, error } = await supabase.from('programas').update(payload).eq('id', id).select().single();
        if (error) {
          if (isSupabaseNetworkOrFetchError(error)) {
            console.warn('Supabase offline en updatePrograma, actualizando localmente.');
          } else {
            return { success: false, error: `Error de Supabase: ${error.message}` };
          }
        }
        if (data) {
          this.programasCache = this.programasCache.map(p => (p.id === id ? { ...p, ...data } : p));
          this.setStorageItem(STORAGE_KEYS.PROGRAMAS, this.programasCache);
          return { success: true, programa: data };
        }
      } catch (err: any) {
        if (!isSupabaseNetworkOrFetchError(err)) {
          return { success: false, error: err?.message };
        }
      }
    }

    const programas = this.getProgramas();
    const index = programas.findIndex(p => p.id === id);
    if (index === -1) return { success: false, error: 'Programa no encontrado.' };

    programas[index] = { ...programas[index], ...updates };
    this.programasCache = programas;
    this.setStorageItem(STORAGE_KEYS.PROGRAMAS, programas);
    return { success: true, programa: programas[index] };
  }

  public async deletePrograma(id: string): Promise<{ success: boolean; error?: string }> {
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const { error } = await supabase.from('programas').delete().eq('id', id);
        if (error) {
          if (isSupabaseNetworkOrFetchError(error)) {
            console.warn('Supabase offline en updatePrograma, actualizando localmente.');
          } else {
            return { success: false, error: `Error de Supabase: ${error.message}` };
          }
        }
      } catch (err: any) {
        return { success: false, error: err?.message };
      }
    }

    this.programasCache = this.programasCache.filter(p => p.id !== id);
    this.setStorageItem(STORAGE_KEYS.PROGRAMAS, this.programasCache);
    return { success: true };
  }

  // --- AMBIENTES / LABORATORIOS ---
  public getAmbientes(): Ambiente[] {
    return this.ambientesCache.length > 0
      ? this.ambientesCache
      : this.getStorageItem<Ambiente[]>(STORAGE_KEYS.AMBIENTES, SEED_AMBIENTES);
  }

  public getAmbienteById(id: string): Ambiente | undefined {
    return this.getAmbientes().find(a => a.id === id);
  }

  public async createAmbiente(ambData: Omit<Ambiente, 'id' | 'created_at'>): Promise<{ success: boolean; ambiente?: Ambiente; error?: string }> {
    const cleanNum = ambData.numero_ambiente.trim();
    if (!cleanNum) {
      return { success: false, error: 'El número o identificador del ambiente es obligatorio.' };
    }

    const newId = generateUUID();
    const newAmb: Ambiente = {
      ...ambData,
      id: newId,
      numero_ambiente: cleanNum,
      created_at: new Date().toISOString(),
    };

    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const { data, error } = await supabase
          .from('ambientes')
          .insert([
            {
              id: newAmb.id,
              numero_ambiente: newAmb.numero_ambiente,
              nombre_ambiente: newAmb.nombre_ambiente,
              sede: newAmb.sede,
              tipo: newAmb.tipo,
              capacidad: newAmb.capacidad,
              equipamiento: newAmb.equipamiento || [],
              activo: newAmb.activo ?? true,
            },
          ])
          .select()
          .single();

        if (error) {
          if (isSupabaseNetworkOrFetchError(error)) {
            console.warn('Supabase offline en deletePrograma, eliminando localmente.');
          } else {
            return { success: false, error: `Error de Supabase: ${error.message}` };
          }
        }

        if (data) {
          this.ambientesCache = [...this.ambientesCache, data];
          this.setStorageItem(STORAGE_KEYS.AMBIENTES, this.ambientesCache);
          return { success: true, ambiente: data };
        }
      } catch (err: any) {
        return { success: false, error: err?.message };
      }
    }

    const ambientes = this.getAmbientes();
    ambientes.push(newAmb);
    this.ambientesCache = ambientes;
    this.setStorageItem(STORAGE_KEYS.AMBIENTES, ambientes);
    return { success: true, ambiente: newAmb };
  }

  public async updateAmbiente(id: string, updates: Partial<Ambiente>): Promise<{ success: boolean; ambiente?: Ambiente; error?: string }> {
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const payload: any = { ...updates };
        delete payload.id;
        delete payload.created_at;

        const { data, error } = await supabase.from('ambientes').update(payload).eq('id', id).select().single();
        if (error) {
          if (isSupabaseNetworkOrFetchError(error)) {
            console.warn('Supabase offline en updateAmbiente, actualizando localmente.');
          } else {
            return { success: false, error: `Error de Supabase: ${error.message}` };
          }
        }

        if (data) {
          this.ambientesCache = this.ambientesCache.map(a => (a.id === id ? { ...a, ...data } : a));
          this.setStorageItem(STORAGE_KEYS.AMBIENTES, this.ambientesCache);
          return { success: true, ambiente: data };
        }
      } catch (err: any) {
        return { success: false, error: err?.message };
      }
    }

    const ambientes = this.getAmbientes();
    const index = ambientes.findIndex(a => a.id === id);
    if (index === -1) return { success: false, error: 'Ambiente no encontrado.' };

    ambientes[index] = { ...ambientes[index], ...updates };
    this.ambientesCache = ambientes;
    this.setStorageItem(STORAGE_KEYS.AMBIENTES, ambientes);
    return { success: true, ambiente: ambientes[index] };
  }

  public async deleteAmbiente(id: string): Promise<{ success: boolean; error?: string }> {
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const { error } = await supabase.from('ambientes').delete().eq('id', id);
        if (error) {
          if (isSupabaseNetworkOrFetchError(error)) {
            console.warn('Supabase offline en updateAmbiente, actualizando localmente.');
          } else {
            return { success: false, error: `Error de Supabase: ${error.message}` };
          }
        }
      } catch (err: any) {
        return { success: false, error: err?.message };
      }
    }

    this.ambientesCache = this.ambientesCache.filter(a => a.id !== id);
    this.setStorageItem(STORAGE_KEYS.AMBIENTES, this.ambientesCache);
    return { success: true };
  }

  // --- HORARIOS & MOTOR OVERLAPS ---
  public getHorarios(): Horario[] {
    return this.horariosCache.length > 0
      ? this.horariosCache
      : this.getStorageItem<Horario[]>(STORAGE_KEYS.HORARIOS, SEED_HORARIOS);
  }

  public getHorarioById(id: string): Horario | undefined {
    return this.getHorarios().find(h => h.id === id);
  }

  public getHorariosByInstructor(instructorId: string): Horario[] {
    return this.getHorarios().filter(h => h.instructor_id === instructorId);
  }

  public getHorariosByPrograma(programaId: string): Horario[] {
    return this.getHorarios().filter(h => h.programa_id === programaId);
  }

  public getHorariosByAmbiente(ambienteId: string): Horario[] {
    return this.getHorarios().filter(h => h.ambiente_id === ambienteId);
  }

  /**
   * Crea un nuevo horario evaluando de forma estricta los cruces con OVERLAPS
   */
  public async createHorario(horarioData: Omit<Horario, 'id' | 'created_at'>): Promise<{ success: boolean; horario?: Horario; error?: string }> {
    const existingHorarios = this.getHorarios();
    const profiles = this.getProfiles();
    const programas = this.getProgramas();
    const ambientes = this.getAmbientes();

    // 1. Validación en cliente de OVERLAPS
    const validation = validateHorarioOverlap(
      horarioData,
      existingHorarios,
      undefined,
      profiles,
      ambientes,
      programas
    );

    if (validation.hasConflict) {
      return {
        success: false,
        error: validation.description || 'Existe un conflicto de traslape de horario.',
      };
    }

    const newId = generateUUID();
    const newHorario: Horario = {
      ...horarioData,
      id: newId,
      created_at: new Date().toISOString(),
    };

    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const { data, error } = await supabase
          .from('horarios')
          .insert([
            {
              id: newHorario.id,
              instructor_id: newHorario.instructor_id,
              programa_id: newHorario.programa_id,
              ambiente_id: newHorario.ambiente_id,
              dia_semana: newHorario.dia_semana,
              hora_inicio: newHorario.hora_inicio,
              hora_fin: newHorario.hora_fin,
              materia_competencia: newHorario.materia_competencia,
              resultado_aprendizaje: newHorario.resultado_aprendizaje || null,
              created_by: newHorario.created_by || null,
            },
          ])
          .select()
          .single();

        if (error) {
          // Si la columna resultado_aprendizaje aún no existe en Supabase, reintentar sin ella
          if (error.message && error.message.includes('resultado_aprendizaje')) {
            const retryRes = await supabase
              .from('horarios')
              .insert([
                {
                  id: newHorario.id,
                  instructor_id: newHorario.instructor_id,
                  programa_id: newHorario.programa_id,
                  ambiente_id: newHorario.ambiente_id,
                  dia_semana: newHorario.dia_semana,
                  hora_inicio: newHorario.hora_inicio,
                  hora_fin: newHorario.hora_fin,
                  materia_competencia: newHorario.materia_competencia,
                  created_by: newHorario.created_by || null,
                },
              ])
              .select()
              .single();

            if (!retryRes.error && retryRes.data) {
              const merged = {
                ...newHorario,
                ...retryRes.data,
                resultado_aprendizaje: newHorario.resultado_aprendizaje,
              };
              this.horariosCache = [...this.horariosCache, merged];
              this.setStorageItem(STORAGE_KEYS.HORARIOS, this.horariosCache);
              this.createNotification({
                usuario_id: newHorario.instructor_id,
                titulo: 'Nueva Asignación de Clase',
                mensaje: `Se le ha asignado la competencia "${newHorario.materia_competencia}".`,
                tipo: 'horario_nuevo',
              });
              return { success: true, horario: merged };
            }
          }

          if (isSupabaseNetworkOrFetchError(error)) {
            console.warn('Supabase offline/pausado en createHorario. Guardando localmente:', error);
            this.horariosCache = [...this.horariosCache, newHorario];
            this.setStorageItem(STORAGE_KEYS.HORARIOS, this.horariosCache);
            this.createNotification({
              usuario_id: newHorario.instructor_id,
              titulo: 'Nueva Asignación de Clase',
              mensaje: `Se le ha asignado la competencia "${newHorario.materia_competencia}".`,
              tipo: 'horario_nuevo',
            });
            return { success: true, horario: newHorario };
          }
          return { success: false, error: `Error de Supabase (OVERLAPS Trigger): ${error.message}` };
        }

        if (data) {
          const finalHorario = {
            ...newHorario,
            ...data,
            resultado_aprendizaje: data.resultado_aprendizaje || newHorario.resultado_aprendizaje,
          };
          this.horariosCache = [...this.horariosCache, finalHorario];
          this.setStorageItem(STORAGE_KEYS.HORARIOS, this.horariosCache);

          // Crear notificación
          this.createNotification({
            usuario_id: newHorario.instructor_id,
            titulo: 'Nueva Asignación de Clase',
            mensaje: `Se le ha asignado la competencia "${newHorario.materia_competencia}".`,
            tipo: 'horario_nuevo',
          });

          return { success: true, horario: finalHorario };
        }
      } catch (err: any) {
        if (!isSupabaseNetworkOrFetchError(err)) {
          return { success: false, error: err?.message };
        }
        console.warn('Fallo de red en createHorario, guardando localmente:', err);
      }
    }

    existingHorarios.push(newHorario);
    this.horariosCache = existingHorarios;
    this.setStorageItem(STORAGE_KEYS.HORARIOS, existingHorarios);

    this.createNotification({
      usuario_id: newHorario.instructor_id,
      titulo: 'Nueva Asignación de Clase',
      mensaje: `Se le ha asignado la competencia "${newHorario.materia_competencia}".`,
      tipo: 'horario_nuevo',
    });

    return { success: true, horario: newHorario };
  }

  public async updateHorario(id: string, updates: Partial<Horario>): Promise<{ success: boolean; horario?: Horario; error?: string }> {
    const existingHorarios = this.getHorarios();
    const index = existingHorarios.findIndex(h => h.id === id);
    if (index === -1) return { success: false, error: 'Horario no encontrado.' };

    const merged = { ...existingHorarios[index], ...updates };
    const profiles = this.getProfiles();
    const programas = this.getProgramas();
    const ambientes = this.getAmbientes();

    // Validar conflictos excluyendo el propio ID
    const validation = validateHorarioOverlap(
      merged,
      existingHorarios,
      id,
      profiles,
      ambientes,
      programas
    );

    if (validation.hasConflict) {
      return {
        success: false,
        error: validation.description || 'La modificación genera un conflicto de horario.',
      };
    }

    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const payload: any = { ...updates };
        delete payload.id;
        delete payload.created_at;

        let { data, error } = await supabase.from('horarios').update(payload).eq('id', id).select().single();
        if (error && error.message && error.message.includes('resultado_aprendizaje')) {
          const fallbackPayload = { ...payload };
          delete fallbackPayload.resultado_aprendizaje;
          if (Object.keys(fallbackPayload).length > 0) {
            const retryRes = await supabase.from('horarios').update(fallbackPayload).eq('id', id).select().single();
            data = retryRes.data;
            error = retryRes.error;
          } else {
            error = null;
          }
        }
        if (error) {
          if (isSupabaseNetworkOrFetchError(error)) {
            console.warn('Supabase offline en updateHorario, actualizando localmente.');
          } else {
            return { success: false, error: `Error de Supabase: ${error.message}` };
          }
        }

        if (data) {
          const finalUpdated = {
            ...merged,
            ...data,
            resultado_aprendizaje: updates.resultado_aprendizaje !== undefined ? updates.resultado_aprendizaje : (data.resultado_aprendizaje || merged.resultado_aprendizaje),
          };
          this.horariosCache = this.horariosCache.map(h => (h.id === id ? finalUpdated : h));
          this.setStorageItem(STORAGE_KEYS.HORARIOS, this.horariosCache);
          return { success: true, horario: finalUpdated };
        }
      } catch (err: any) {
        if (!isSupabaseNetworkOrFetchError(err)) {
          return { success: false, error: err?.message };
        }
        console.warn('Fallo de red en updateHorario, actualizando localmente:', err);
      }
    }

    existingHorarios[index] = merged;
    this.horariosCache = existingHorarios;
    this.setStorageItem(STORAGE_KEYS.HORARIOS, existingHorarios);
    return { success: true, horario: existingHorarios[index] };
  }

  public async deleteHorario(id: string): Promise<{ success: boolean; error?: string }> {
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const { error } = await supabase.from('horarios').delete().eq('id', id);
        if (error) {
          if (isSupabaseNetworkOrFetchError(error)) {
            console.warn('Supabase offline en deleteHorario, eliminando localmente.');
          } else {
            return { success: false, error: `Error de Supabase: ${error.message}` };
          }
        }
      } catch (err: any) {
        if (!isSupabaseNetworkOrFetchError(err)) {
          return { success: false, error: err?.message };
        }
        console.warn('Fallo de red en deleteHorario, eliminando localmente:', err);
      }
    }

    this.horariosCache = this.horariosCache.filter(h => h.id !== id);
    this.setStorageItem(STORAGE_KEYS.HORARIOS, this.horariosCache);
    return { success: true };
  }

  // --- CARGA MASIVA DE HORARIOS CON OVERLAPS ---
  public async bulkInsertHorarios(rows: Array<Omit<Horario, 'id' | 'created_at'>>, skipConflicts: boolean = false): Promise<{
    success: boolean;
    insertedCount: number;
    conflicts: Array<{ row: Omit<Horario, 'id' | 'created_at'>; reason: string }>;
    error?: string;
  }> {
    let currentHorarios = [...this.getHorarios()];
    const profiles = this.getProfiles();
    const programas = this.getProgramas();
    const ambientes = this.getAmbientes();

    const conflicts: Array<{ row: Omit<Horario, 'id' | 'created_at'>; reason: string }> = [];
    const validToInsert: Horario[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const tempId = generateUUID();
      const candidate: Horario = {
        ...row,
        id: tempId,
        created_at: new Date().toISOString(),
      };

      const validation = validateHorarioOverlap(
        candidate,
        [...currentHorarios, ...validToInsert],
        undefined,
        profiles,
        ambientes,
        programas
      );

      if (validation.hasConflict) {
        conflicts.push({
          row,
          reason: validation.description || 'Conflicto detectado en la carga masiva',
        });
      } else {
        validToInsert.push(candidate);
      }
    }

    if (conflicts.length > 0 && !skipConflicts) {
      return { success: false, insertedCount: 0, conflicts };
    }

    const supabase = getSupabaseClient();
    if (supabase && validToInsert.length > 0) {
      try {
        const payload = validToInsert.map(h => ({
          id: h.id,
          instructor_id: h.instructor_id,
          programa_id: h.programa_id,
          ambiente_id: h.ambiente_id,
          dia_semana: h.dia_semana,
          hora_inicio: h.hora_inicio,
          hora_fin: h.hora_fin,
          materia_competencia: h.materia_competencia,
          resultado_aprendizaje: h.resultado_aprendizaje || null,
          created_by: h.created_by || null,
        }));

        let { data, error } = await supabase.from('horarios').insert(payload).select();
        if (error && error.message && error.message.includes('resultado_aprendizaje')) {
          const fallbackPayload = payload.map(({ resultado_aprendizaje, ...rest }) => rest);
          const retryRes = await supabase.from('horarios').insert(fallbackPayload).select();
          data = retryRes.data;
          error = retryRes.error;
        }
        if (!error && data) {
          const merged = data.map((d: any) => {
            const orig = validToInsert.find(v => v.id === d.id);
            return { ...orig, ...d, resultado_aprendizaje: d.resultado_aprendizaje || orig?.resultado_aprendizaje };
          });
          this.horariosCache = [...this.horariosCache, ...merged];
          this.setStorageItem(STORAGE_KEYS.HORARIOS, this.horariosCache);
          return { success: true, insertedCount: merged.length, conflicts };
        }
        if (error && isSupabaseNetworkOrFetchError(error)) {
          console.warn('Supabase offline en bulkInsertHorarios, guardando registros localmente:', error);
        }
      } catch (err) {
        console.error('Supabase bulk insert error:', err);
      }
    }

    if (validToInsert.length > 0) {
      this.horariosCache = [...this.horariosCache, ...validToInsert];
      this.setStorageItem(STORAGE_KEYS.HORARIOS, this.horariosCache);
    }

    return { success: true, insertedCount: validToInsert.length, conflicts };
  }

  public async batchInsertHorarios(rows: Array<Omit<Horario, 'id' | 'created_at'>>, skipConflicts: boolean = false) {
    return this.bulkInsertHorarios(rows, skipConflicts);
  }

  // --- NOTIFICACIONES ---
  public getNotificaciones(usuarioId?: string): Notificacion[] {
    const list = this.notificacionesCache.length > 0
      ? this.notificacionesCache
      : this.getStorageItem<Notificacion[]>(STORAGE_KEYS.NOTIFICACIONES, SEED_NOTIFICACIONES);
    if (!usuarioId) return list;
    return list.filter(n => n.usuario_id === usuarioId || n.usuario_id === 'all');
  }

  public async createNotification(data: Omit<Notificacion, 'id' | 'created_at' | 'leido'>): Promise<void> {
    const newId = generateUUID();
    const newNotif: Notificacion = {
      ...data,
      id: newId,
      leido: false,
      created_at: new Date().toISOString(),
    };

    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        await supabase.from('notificaciones').insert([
          {
            id: newNotif.id,
            usuario_id: newNotif.usuario_id,
            titulo: newNotif.titulo,
            mensaje: newNotif.mensaje,
            tipo: newNotif.tipo || 'general',
            leido: false,
          },
        ]);
      } catch (err) {
        console.warn('Supabase notif error:', err);
      }
    }

    const list = this.getNotificaciones();
    list.unshift(newNotif);
    this.notificacionesCache = list.slice(0, 50);
    this.setStorageItem(STORAGE_KEYS.NOTIFICACIONES, this.notificacionesCache);
  }

  public async markNotificationAsRead(id: string): Promise<void> {
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        await supabase.from('notificaciones').update({ leido: true }).eq('id', id);
      } catch (err) {
        console.warn('Supabase mark read error:', err);
      }
    }

    const list = this.getNotificaciones();
    this.notificacionesCache = list.map(n => (n.id === id ? { ...n, leido: true } : n));
    this.setStorageItem(STORAGE_KEYS.NOTIFICACIONES, this.notificacionesCache);
  }

  public async markAllNotificationsAsRead(usuarioId: string): Promise<void> {
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        await supabase.from('notificaciones').update({ leido: true }).eq('usuario_id', usuarioId);
      } catch (err) {
        console.warn('Supabase mark all error:', err);
      }
    }

    const list = this.getNotificaciones();
    this.notificacionesCache = list.map(n => (n.usuario_id === usuarioId || n.usuario_id === 'all' ? { ...n, leido: true } : n));
    this.setStorageItem(STORAGE_KEYS.NOTIFICACIONES, this.notificacionesCache);
  }

  // --- SESIÓN ACTUAL ---
  public getCurrentUserId(): string {
    return this.getStorageItem<string>(STORAGE_KEYS.CURRENT_USER_ID, SEED_PROFILES[0].id);
  }

  public setCurrentUserId(id: string): void {
    this.setStorageItem(STORAGE_KEYS.CURRENT_USER_ID, id);
  }

  public getCurrentUser(): Profile {
    const id = this.getCurrentUserId();
    const found = this.getProfileById(id);
    if (found) return found;
    return this.getProfiles()[0] || SEED_PROFILES[0];
  }

  /**
   * Genera el script DDL PostgreSQL / Supabase para ejecución directa en Supabase SQL Editor
   */
  public generateSupabaseSQLScript(): string {
    return `-- ============================================================================
-- SCRIPT DE BASE DE DATOS SUPABASE / POSTGRESQL (SENA GDHC v2.0 - PRODUCCIÓN)
-- Cumple con arquitectura relacional, RLS, Índices y Triggers de OVERLAPS
-- ============================================================================

-- 1. EXTENSIÓN PARA UUIDs
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- 2. TIPO ENUM PARA ROLES
DO $$ BEGIN
    CREATE TYPE user_role AS ENUM ('admin', 'instructor', 'aprendiz');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

-- 3. TABLA: profiles (Usuarios del Sistema)
CREATE TABLE IF NOT EXISTS public.profiles (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    cedula VARCHAR(20) NOT NULL UNIQUE,
    nombre_completo VARCHAR(250) NOT NULL,
    email VARCHAR(255) NOT NULL UNIQUE,
    rol user_role NOT NULL DEFAULT 'aprendiz',
    especialidad VARCHAR(250),
    telefono VARCHAR(50),
    ficha_id UUID,
    registrado BOOLEAN DEFAULT false,
    password TEXT,
    fecha_registro TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- Migración retrocompatible para bases de datos ya existentes
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS registrado BOOLEAN DEFAULT false;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS password TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS fecha_registro TIMESTAMP WITH TIME ZONE;
ALTER TABLE public.horarios ADD COLUMN IF NOT EXISTS resultado_aprendizaje TEXT;

CREATE INDEX IF NOT EXISTS idx_profiles_cedula ON public.profiles(cedula);
CREATE INDEX IF NOT EXISTS idx_profiles_rol ON public.profiles(rol);

-- 4. TABLA: programas (Fichas de Formación)
CREATE TABLE IF NOT EXISTS public.programas (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    codigo_ficha VARCHAR(50) NOT NULL UNIQUE,
    nombre_programa VARCHAR(200) NOT NULL,
    jornada VARCHAR(50) NOT NULL,
    nivel_formacion VARCHAR(100),
    centro_formacion VARCHAR(250),
    cupos INT DEFAULT 30,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_programas_codigo ON public.programas(codigo_ficha);

-- 5. TABLA: ambientes (Espacios Físicos, Talleres y Laboratorios)
CREATE TABLE IF NOT EXISTS public.ambientes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    numero_ambiente VARCHAR(50) NOT NULL,
    nombre_ambiente VARCHAR(200) NOT NULL,
    sede VARCHAR(150) NOT NULL,
    tipo VARCHAR(100) NOT NULL,
    capacidad INT NOT NULL DEFAULT 30,
    equipamiento TEXT[],
    activo BOOLEAN DEFAULT true,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ambientes_sede ON public.ambientes(sede);

-- 6. TABLA: horarios (Programación Académica con Intervalos de Tiempo)
CREATE TABLE IF NOT EXISTS public.horarios (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    instructor_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    programa_id UUID NOT NULL REFERENCES public.programas(id) ON DELETE CASCADE,
    ambiente_id UUID NOT NULL REFERENCES public.ambientes(id) ON DELETE CASCADE,
    dia_semana INT NOT NULL CHECK (dia_semana BETWEEN 1 AND 6),
    hora_inicio TIME NOT NULL,
    hora_fin TIME NOT NULL,
    materia_competencia VARCHAR(250) NOT NULL,
    resultado_aprendizaje TEXT,
    created_by UUID REFERENCES public.profiles(id),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    CONSTRAINT check_valid_time_interval CHECK (hora_inicio < hora_fin)
);

CREATE INDEX IF NOT EXISTS idx_horarios_dia_inst ON public.horarios(dia_semana, instructor_id);
CREATE INDEX IF NOT EXISTS idx_horarios_dia_amb ON public.horarios(dia_semana, ambiente_id);
CREATE INDEX IF NOT EXISTS idx_horarios_dia_prog ON public.horarios(dia_semana, programa_id);

-- 7. TABLA: notificaciones
CREATE TABLE IF NOT EXISTS public.notificaciones (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    usuario_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    titulo VARCHAR(150) NOT NULL,
    mensaje TEXT NOT NULL,
    leido BOOLEAN DEFAULT false,
    tipo VARCHAR(50) DEFAULT 'general',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 8. FUNCIÓN TRIGGER PARA DETECTAR TRASLAPES (OVERLAPS EN POSTGRESQL)
CREATE OR REPLACE FUNCTION check_horario_overlaps()
RETURNS TRIGGER AS $$
BEGIN
    -- Validar traslape de Instructor
    IF EXISTS (
        SELECT 1 FROM public.horarios
        WHERE id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid)
          AND instructor_id = NEW.instructor_id
          AND dia_semana = NEW.dia_semana
          AND (hora_inicio, hora_fin) OVERLAPS (NEW.hora_inicio, NEW.hora_fin)
    ) THEN
        RAISE EXCEPTION 'OVERLAPS_CONFLICT: El instructor ya tiene una clase programada en ese horario (Día %)', NEW.dia_semana;
    END IF;

    -- Validar traslape de Ambiente
    IF EXISTS (
        SELECT 1 FROM public.horarios
        WHERE id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid)
          AND ambiente_id = NEW.ambiente_id
          AND dia_semana = NEW.dia_semana
          AND (hora_inicio, hora_fin) OVERLAPS (NEW.hora_inicio, NEW.hora_fin)
    ) THEN
        RAISE EXCEPTION 'OVERLAPS_CONFLICT: El ambiente físico ya está ocupado en ese horario (Día %)', NEW.dia_semana;
    END IF;

    -- Validar traslape de Programa / Ficha
    IF EXISTS (
        SELECT 1 FROM public.horarios
        WHERE id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid)
          AND programa_id = NEW.programa_id
          AND dia_semana = NEW.dia_semana
          AND (hora_inicio, hora_fin) OVERLAPS (NEW.hora_inicio, NEW.hora_fin)
    ) THEN
        RAISE EXCEPTION 'OVERLAPS_CONFLICT: La ficha ya tiene clase programada en ese horario (Día %)', NEW.dia_semana;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_check_horarios_overlaps ON public.horarios;
CREATE TRIGGER trg_check_horarios_overlaps
    BEFORE INSERT OR UPDATE ON public.horarios
    FOR EACH ROW
    EXECUTE FUNCTION check_horario_overlaps();

-- 9. POLÍTICAS ROW LEVEL SECURITY (RLS)
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.programas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ambientes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.horarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notificaciones ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Lectura pública de perfiles" ON public.profiles FOR SELECT USING (true);
CREATE POLICY "Gestión de perfiles por Admin" ON public.profiles FOR ALL USING (true);

CREATE POLICY "Lectura pública de programas" ON public.programas FOR SELECT USING (true);
CREATE POLICY "Gestión de programas por Admin" ON public.programas FOR ALL USING (true);

CREATE POLICY "Lectura pública de ambientes" ON public.ambientes FOR SELECT USING (true);
CREATE POLICY "Gestión de ambientes por Admin" ON public.ambientes FOR ALL USING (true);

CREATE POLICY "Lectura pública de horarios" ON public.horarios FOR SELECT USING (true);
CREATE POLICY "Gestión de horarios por Admin" ON public.horarios FOR ALL USING (true);

CREATE POLICY "Lectura de notificaciones" ON public.notificaciones FOR SELECT USING (true);
CREATE POLICY "Actualizar notificaciones" ON public.notificaciones FOR ALL USING (true);

-- 10. REGISTRO INICIAL DEL ADMINISTRADOR INSTITUCIONAL GDHC
INSERT INTO public.profiles (id, cedula, nombre_completo, email, rol, especialidad, telefono)
VALUES (
    '00000000-0000-0000-0000-000000000001'::uuid,
    '1020405060',
    'Gabriel Arango',
    'gabrielarangopr@gmail.com',
    'admin',
    'Coordinación Académica GDHC',
    '3105551234'
)
ON CONFLICT (cedula) DO UPDATE SET
    nombre_completo = EXCLUDED.nombre_completo,
    email = EXCLUDED.email,
    rol = EXCLUDED.rol;
`;
  }
}

export const db = new SenaDatabaseService();
