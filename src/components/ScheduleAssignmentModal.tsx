import React, { useState, useEffect, useMemo } from 'react';
import { X, Calendar, Clock, MapPin, User, BookOpen, AlertCircle, CheckCircle2 } from 'lucide-react';
import { Horario, Profile, Ambiente, Programa } from '../types';
import { validateHorarioOverlap, DIAS_SEMANA, timeToMinutes } from '../services/overlapEngine';

interface ScheduleAssignmentModalProps {
  isOpen?: boolean;
  initialHorario?: Partial<Horario>;
  isEditing?: boolean;
  horarios?: Horario[];
  existingHorarios?: Horario[];
  profiles: Profile[];
  ambientes: Ambiente[];
  programas: Programa[];
  currentUserId?: string;
  defaultDay?: number;
  defaultTime?: string;
  onSave: (horario: Omit<Horario, 'id' | 'created_at'>) => any;
  onClose: () => void;
}

export const ScheduleAssignmentModal: React.FC<ScheduleAssignmentModalProps> = ({
  isOpen = true,
  initialHorario,
  isEditing = false,
  horarios,
  existingHorarios,
  profiles = [],
  ambientes = [],
  programas = [],
  currentUserId,
  defaultDay,
  defaultTime,
  onSave,
  onClose,
}) => {
  // Lista unificada y memorizada para evitar ciclos infinitos en useEffect
  const activeHorariosList = useMemo(
    () => (Array.isArray(horarios) ? horarios : Array.isArray(existingHorarios) ? existingHorarios : []),
    [horarios, existingHorarios]
  );

  const instructors = useMemo(
    () => (Array.isArray(profiles) ? profiles.filter(p => p.rol === 'instructor') : []),
    [profiles]
  );

  const effectiveIsEditing = isEditing || Boolean(initialHorario?.id);

  const normalizeStartTime = (t?: string) => {
    if (!t) return '07:00';
    return timeToMinutes(t) < 7 * 60 ? '07:00' : t;
  };

  const computeDefaultEndTime = (startStr: string) => {
    const parts = startStr.split(':').map(Number);
    const h = isNaN(parts[0]) ? 7 : parts[0];
    const m = isNaN(parts[1]) ? 0 : parts[1];
    const nextH = Math.min(22, Math.max(8, h + 1));
    return `${String(nextH).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  };

  const [instructorId, setInstructorId] = useState(initialHorario?.instructor_id || instructors[0]?.id || '');
  const [programaId, setProgramaId] = useState(initialHorario?.programa_id || programas[0]?.id || '');
  const [ambienteId, setAmbienteId] = useState(initialHorario?.ambiente_id || ambientes[0]?.id || '');
  const [diaSemana, setDiaSemana] = useState<number>(() => {
    if (initialHorario?.dia_semana) return Number(initialHorario.dia_semana);
    if (defaultDay !== undefined && defaultDay !== null) return Number(defaultDay);
    return 1;
  });
  const [horaInicio, setHoraInicio] = useState<string>(() => {
    if (initialHorario?.hora_inicio) return initialHorario.hora_inicio;
    if (defaultTime) return normalizeStartTime(defaultTime);
    return '07:00';
  });

  const [horaFin, setHoraFin] = useState<string>(() => {
    if (initialHorario?.hora_fin) return initialHorario.hora_fin;
    const start = defaultTime ? normalizeStartTime(defaultTime) : '07:00';
    return computeDefaultEndTime(start);
  });

  const [materiaCompetencia, setMateriaCompetencia] = useState(initialHorario?.materia_competencia || '');
  const [resultadoAprendizaje, setResultadoAprendizaje] = useState(initialHorario?.resultado_aprendizaje || '');
  
  const [liveConflict, setLiveConflict] = useState<any>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Sincronizar estados cuando cambian las props iniciales o valores por defecto
  useEffect(() => {
    if (initialHorario?.instructor_id) setInstructorId(initialHorario.instructor_id);
    else if (!instructorId && instructors[0]?.id) setInstructorId(instructors[0].id);

    if (initialHorario?.programa_id) setProgramaId(initialHorario.programa_id);
    else if (!programaId && programas[0]?.id) setProgramaId(programas[0].id);

    if (initialHorario?.ambiente_id) setAmbienteId(initialHorario.ambiente_id);
    else if (!ambienteId && ambientes[0]?.id) setAmbienteId(ambientes[0].id);

    if (initialHorario?.dia_semana) setDiaSemana(Number(initialHorario.dia_semana));
    else if (defaultDay !== undefined && defaultDay !== null) setDiaSemana(Number(defaultDay));

    if (initialHorario?.hora_inicio) {
      setHoraInicio(initialHorario.hora_inicio);
    } else if (defaultTime) {
      const safeStart = normalizeStartTime(defaultTime);
      setHoraInicio(safeStart);
      if (!initialHorario?.hora_fin) {
        setHoraFin(computeDefaultEndTime(safeStart));
      }
    }

    if (initialHorario?.hora_fin) setHoraFin(initialHorario.hora_fin);
    if (initialHorario?.materia_competencia !== undefined) setMateriaCompetencia(initialHorario.materia_competencia);
    if (initialHorario?.resultado_aprendizaje !== undefined) setResultadoAprendizaje(initialHorario.resultado_aprendizaje || '');
  }, [initialHorario, defaultDay, defaultTime]);

  // Ejecutar validación de OVERLAPS en tiempo real cada vez que cambia un campo
  useEffect(() => {
    if (!instructorId || !programaId || !ambienteId || !horaInicio || !horaFin) {
      setLiveConflict(null);
      return;
    }

    const conflict = validateHorarioOverlap(
      {
        instructor_id: instructorId,
        programa_id: programaId,
        ambiente_id: ambienteId,
        dia_semana: Number(diaSemana),
        hora_inicio: horaInicio,
        hora_fin: horaFin,
      },
      activeHorariosList,
      effectiveIsEditing && initialHorario?.id ? initialHorario.id : undefined,
      profiles,
      ambientes,
      programas
    );

    setLiveConflict(conflict);
  }, [instructorId, programaId, ambienteId, diaSemana, horaInicio, horaFin, activeHorariosList, effectiveIsEditing, initialHorario, profiles, ambientes, programas]);

  const handleHoraInicioChange = (newStart: string) => {
    setHoraInicio(newStart);
    if (newStart && (!horaFin || timeToMinutes(horaFin) <= timeToMinutes(newStart))) {
      setHoraFin(computeDefaultEndTime(newStart));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!programaId || !instructorId || !ambienteId) {
      setFormError('Debes seleccionar un Programa/Ficha, un Instructor y un Ambiente disponibles.');
      return;
    }

    if (!materiaCompetencia.trim()) {
      setFormError('Por favor ingrese la competencia o asignatura a impartir.');
      return;
    }

    if (!resultadoAprendizaje.trim()) {
      setFormError('Por favor ingrese el Resultado de Aprendizaje (RAP) asociado a la competencia.');
      return;
    }

    if (timeToMinutes(horaInicio) < 7 * 60) {
      setFormError('No se permiten clases antes de las 07:00 AM según el reglamento de jornada SENA.');
      return;
    }

    if (timeToMinutes(horaFin) > 22 * 60) {
      setFormError('La hora de fin no puede superar las 22:00.');
      return;
    }

    if (timeToMinutes(horaInicio) >= timeToMinutes(horaFin)) {
      setFormError('La hora de inicio debe ser anterior a la hora de fin.');
      return;
    }

    if (liveConflict && liveConflict.hasConflict) {
      setFormError(`No se puede guardar: ${liveConflict.description}`);
      return;
    }

    const adminFallbackId = profiles.find(p => p.rol === 'admin')?.id || '';
    const payload: Omit<Horario, 'id' | 'created_at'> = {
      instructor_id: instructorId,
      programa_id: programaId,
      ambiente_id: ambienteId,
      dia_semana: Number(diaSemana),
      hora_inicio: horaInicio,
      hora_fin: horaFin,
      materia_competencia: materiaCompetencia.trim(),
      resultado_aprendizaje: resultadoAprendizaje.trim() || undefined,
      created_by: currentUserId || adminFallbackId,
    };

    setIsSubmitting(true);
    try {
      const success = await onSave(payload);
      if (success) {
        onClose();
      }
    } catch (err: any) {
      setFormError(err?.message || 'Ocurrió un error inesperado al guardar el horario.');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isOpen === false) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs animate-in fade-in">
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-xl max-w-lg w-full max-h-[92vh] flex flex-col border border-slate-200 dark:border-slate-800 overflow-hidden transition-colors">
        {/* Modal Header */}
        <div className="bg-[#00324D] dark:bg-slate-950 text-white p-4 flex items-center justify-between shrink-0">
          <div className="flex items-center space-x-2">
            <Calendar className="w-5 h-5 text-[#39A900]" />
            <h3 className="text-sm sm:text-base font-bold">
              {effectiveIsEditing ? 'Editar Asignación de Horario' : 'Asignar Nuevo Bloque de Horario'}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-300 hover:text-white p-1 rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Form */}
        <form onSubmit={handleSubmit} className="p-5 space-y-4 overflow-y-auto">
          {/* Live Validation Indicator Banner */}
          {liveConflict && (
            <div
              className={`p-3 rounded-xl border text-xs flex items-start space-x-2.5 transition-all ${
                liveConflict.hasConflict
                  ? 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-900 text-red-700 dark:text-red-300'
                  : 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
              }`}
            >
              {liveConflict.hasConflict ? (
                <AlertCircle className="w-4 h-4 text-[#D32F2F] dark:text-red-400 shrink-0 mt-0.5" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-[#39A900] dark:text-emerald-400 shrink-0 mt-0.5" />
              )}
              <div className="flex-1">
                <span className="font-bold">
                  {liveConflict.hasConflict ? 'Cruce Detectado: ' : 'Validación Exitosa: '}
                </span>
                <span>{liveConflict.description}</span>
              </div>
            </div>
          )}

          {formError && (
            <div className="p-2.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-xs rounded-xl">
              {formError}
            </div>
          )}

          {/* Ficha / Programa */}
          <div>
            <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1 flex items-center">
              <BookOpen className="w-3.5 h-3.5 mr-1 text-[#00324D] dark:text-emerald-400" />
              Programa / Ficha de Formación *
            </label>
            <select
              value={programaId}
              onChange={e => setProgramaId(e.target.value)}
              required
              className="w-full p-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#39A900] focus:outline-hidden"
            >
              {programas.length === 0 && <option value="">Sin fichas registradas</option>}
              {programas.map(p => (
                <option key={p.id} value={p.id}>
                  {p.codigo_ficha} - {p.nombre_programa} ({p.jornada})
                </option>
              ))}
            </select>
          </div>

          {/* Instructor Selector */}
          <div>
            <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1 flex items-center">
              <User className="w-3.5 h-3.5 mr-1 text-[#39A900]" />
              Instructor Responsable *
            </label>
            <select
              value={instructorId}
              onChange={e => setInstructorId(e.target.value)}
              required
              className="w-full p-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#39A900] focus:outline-hidden"
            >
              {instructors.length === 0 && <option value="">Sin instructores registrados</option>}
              {instructors.map(inst => (
                <option key={inst.id} value={inst.id}>
                  {inst.nombre_completo} (CC: {inst.cedula}) - {inst.especialidad || 'Instructor SENA'}
                </option>
              ))}
            </select>
          </div>

          {/* Ambiente / Salón */}
          <div>
            <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1 flex items-center">
              <MapPin className="w-3.5 h-3.5 mr-1 text-[#0288D1] dark:text-sky-400" />
              Ambiente / Espacio de Formación *
            </label>
            <select
              value={ambienteId}
              onChange={e => setAmbienteId(e.target.value)}
              required
              className="w-full p-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#39A900] focus:outline-hidden"
            >
              {ambientes.length === 0 && <option value="">Sin ambientes registrados</option>}
              {ambientes.map(amb => (
                <option key={amb.id} value={amb.id}>
                  {amb.numero_ambiente} - {amb.nombre_ambiente} ({amb.sede}) [Cap: {amb.capacidad}]
                </option>
              ))}
            </select>
          </div>

          {/* Día de la Semana y Horarios */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1 flex items-center">
                <Calendar className="w-3.5 h-3.5 mr-1 text-slate-500" />
                Día *
              </label>
              <select
                value={diaSemana}
                onChange={e => setDiaSemana(Number(e.target.value))}
                className="w-full p-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#39A900] focus:outline-hidden"
              >
                {DIAS_SEMANA.map(d => (
                  <option key={d.id} value={d.id}>
                    {d.nombre}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1 flex items-center">
                <Clock className="w-3.5 h-3.5 mr-1 text-slate-500" />
                Hora Inicio *
              </label>
              <input
                type="time"
                min="07:00"
                max="21:59"
                value={horaInicio}
                onChange={e => handleHoraInicioChange(e.target.value)}
                required
                className="w-full p-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#39A900] focus:outline-hidden"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1 flex items-center">
                <Clock className="w-3.5 h-3.5 mr-1 text-slate-500" />
                Hora Fin *
              </label>
              <input
                type="time"
                min="07:01"
                max="22:00"
                value={horaFin}
                onChange={e => setHoraFin(e.target.value)}
                required
                className="w-full p-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#39A900] focus:outline-hidden"
              />
            </div>
          </div>

          {/* Competencia y Resultado de Aprendizaje (RAP) */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1 flex items-center gap-1.5">
                <BookOpen className="w-3.5 h-3.5 text-[#39A900]" />
                <span>Norma / Competencia a Impartir *</span>
              </label>
              <input
                type="text"
                value={materiaCompetencia}
                onChange={e => setMateriaCompetencia(e.target.value)}
                required
                placeholder="Ej: Construcción de Bases de Datos Relacionales"
                className="w-full p-2.5 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:ring-2 focus:ring-[#39A900] focus:outline-hidden"
              />
              <span className="text-[10px] text-slate-400 mt-1 block">
                Define la competencia laboral o técnica del programa de formación.
              </span>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1 flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                <span>Resultado de Aprendizaje (RAP) *</span>
              </label>
              <input
                type="text"
                value={resultadoAprendizaje}
                onChange={e => setResultadoAprendizaje(e.target.value)}
                required
                placeholder="Ej: RAP 01 - Diseñar el modelo entidad-relación del sistema"
                className="w-full p-2.5 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:ring-2 focus:ring-[#39A900] focus:outline-hidden"
              />
              <span className="text-[10px] text-slate-400 mt-1 block">
                Logro evaluativo específico asociado a la competencia.
              </span>
            </div>
          </div>

          {/* Form Actions */}
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end space-x-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-xl transition-colors cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={Boolean(liveConflict?.hasConflict) || isSubmitting}
              className={`px-4 py-2 text-xs font-bold text-white rounded-xl transition-colors shadow-xs cursor-pointer ${
                liveConflict?.hasConflict || isSubmitting
                  ? 'bg-slate-400 dark:bg-slate-700 cursor-not-allowed opacity-60'
                  : 'bg-[#39A900] hover:bg-[#226d00]'
              }`}
            >
              {isSubmitting ? 'Guardando...' : effectiveIsEditing ? 'Actualizar Horario' : 'Guardar Horario'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
