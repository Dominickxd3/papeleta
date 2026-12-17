(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HorariosMarcaciones = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  // Marcas a esta distancia o menos de la anterior se toman como repetición
  // (el colaborador marcó dos veces por error).
  const TOLERANCIA_REPETIDA_MIN = 5;
  // Un break más largo que esto se muestra, pero queda Por revisar.
  const BREAK_MAXIMO_MIN = 120;
  // Horario habitual en que salen a break (12, 13 o 14 h). Solo se usa para
  // decidir si una marca suelta, sin regreso, es una salida a break.
  const VENTANA_BREAK = { desde: 12 * 60, hasta: 15 * 60, texto: '12:00 a 14:59' };
  // Duración normal del break.
  const BREAK_NORMAL_MIN = 60;
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

  function minutos(hora) {
    const match = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(String(hora || '').trim());
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
    return Number(match[1]) * 60 + Number(match[2]);
  }

  // Agrupa marcas consecutivas separadas por TOLERANCIA_REPETIDA_MIN o menos.
  function agrupar(marcas, tiempos) {
    const grupos = [];
    tiempos.forEach((t, i) => {
      const actual = grupos[grupos.length - 1];
      if (actual && t - actual.fin <= TOLERANCIA_REPETIDA_MIN) {
        actual.fin = t; actual.marcas.push(marcas[i]); actual.idx.push(i);
      } else {
        grupos.push({ inicio: t, fin: t, marcas: [marcas[i]], idx: [i] });
      }
    });
    return grupos;
  }

  // Marcas antes de la entrada programada son parte de la entrada, y marcas
  // desde la salida programada son parte de la salida (p. ej. con horario
  // 07:00 – 16:00, 16:25 y 16:34 son la salida; la salida es 16:34).
  function fusionarConHorario(grupos, entrada, salida) {
    const unir = (a, b) => ({ inicio: a.inicio, fin: b.fin, marcas: a.marcas.concat(b.marcas), idx: a.idx.concat(b.idx) });
    if (salida !== null) {
      while (grupos.length > 1 && grupos[grupos.length - 2].inicio >= salida) {
        const b = grupos.pop(); grupos.push(unir(grupos.pop(), b));
      }
    }
    if (entrada !== null) {
      while (grupos.length > 1 && grupos[1].fin <= entrada) {
        const a = grupos.shift(); grupos[0] = unir(a, grupos[0]);
      }
    }
    return grupos;
  }

  // Regla de un solo break por jornada, para 3 a 8 marcas:
  //   entrada = primera marca, salida = última marca;
  //   break   = desde la primera hasta la última marca intermedia (se suma
  //             todo el intervalo). Las marcas repetidas no cambian la
  //             entrada, el break ni la salida; se conservan en el historial.
  function analizar(fila) {
    const marcas = Array.from({ length: 8 }, (_, i) => String(fila[`Marca${i + 1}`] || '').trim());
    const presentes = marcas.filter(Boolean);
    const cantidad = Number(fila.CantidadMarcas) || 0;
    const resultado = { marcas: presentes, cantidad, salidaBreak: '', retornoBreak: '', minutosBreak: null,
      repetidas: [], retornoEstimado: '', excesoBreak: 0, sinMarcasBreak: false, ...jornada(fila, presentes, cantidad) };
    const revisar = (motivo, extra) => ({ ...resultado, ...extra, estado: 'revisar', motivo });
    if (!cantidad && !presentes.length) return { ...resultado, estado: 'sinRegistro', motivo: 'Sin marcaciones' };
    if (cantidad !== presentes.length) return revisar('No se dispone de todas las marcas del día');
    const entrada = minutos(fila.HoraEntradaProgramada);
    const salida = minutos(fila.HoraSalidaProgramada);
    // Sin marcas de break. Si se retiró antes de su salida programada, es
    // que no tomó break (trabajó de corrido y salió una hora antes).
    const sinBreak = (repetidas, nota) => {
      const ultima = minutos(presentes[presentes.length - 1]);
      const temprano = salida !== null && ultima !== null && ultima < salida;
      // Se fue antes de la hora de break (12:00) en un turno que la incluye:
      // no "se saltó" el break, solo salió temprano. No le corresponde esa hora.
      const antesDelBreak = temprano && entrada !== null && entrada < VENTANA_BREAK.desde &&
        salida > VENTANA_BREAK.desde && ultima < VENTANA_BREAK.desde;
      if (antesDelBreak) {
        return { ...resultado, repetidas, sinMarcasBreak: false, antesDelBreak: true, estado: 'sinRegistro',
          motivo: `Se retiró a las ${presentes[presentes.length - 1]}, antes del horario de break (desde ${hhmm(VENTANA_BREAK.desde)}): no le corresponde la hora de break.${nota}` };
      }
      return temprano
        ? { ...resultado, repetidas, sinMarcasBreak: true, estado: 'sinBreak',
          motivo: `No tomó break: trabajó de corrido y se retiró a las ${presentes[presentes.length - 1]}, antes de su salida (${fila.HoraSalidaProgramada}).${nota}` }
        : { ...resultado, repetidas, sinMarcasBreak: true, estado: 'sinRegistro',
          motivo: repetidas.length ? `Sin marcas de break: las marcas extra son repeticiones de la entrada o la salida.${nota}` : 'No hay marcas intermedias para identificar el break' };
    };
    if (cantidad === 2) {
      const [a, b] = presentes.map(minutos);
      if (a !== null && b !== null && a < b && !(entrada !== null && salida !== null && salida <= entrada)) return sinBreak([], '');
    }
    if (cantidad <= 2) return { ...resultado, estado: 'sinRegistro', motivo: 'No hay marcas intermedias para identificar el break' };
    if (entrada !== null && salida !== null && salida <= entrada) return revisar('Turno que cruza medianoche: revisar las marcas');
    const tiempos = presentes.map(minutos);
    if (tiempos.some((m) => m === null) || tiempos.some((m, i) => i > 0 && m < tiempos[i - 1])) {
      return revisar('Las marcas no forman una secuencia horaria válida');
    }

    const grupos = fusionarConHorario(agrupar(presentes, tiempos), entrada, salida);
    // Se usan la entrada (primera), la salida (última), la salida a break
    // (primera intermedia) y el retorno (última intermedia). Toda otra marca
    // es una repetición: no cambia nada y se conserva en el historial.
    const repetidasSin = (...usadas) => presentes.filter((_, i) => !usadas.includes(i));
    const notaDe = (rep) => rep.length
      ? ` ${rep.length === 1 ? 'Una marca repetida se conserva' : `${rep.length} marcas repetidas se conservan`} en el historial.`
      : '';
    const ultimaIdx = presentes.length - 1;
    if (grupos.length === 1) {
      return revisar('Todas las marcas son casi a la misma hora: revisar entrada y salida', { repetidas: repetidasSin(0, ultimaIdx) });
    }
    // Una sola marca de break, sin pareja: se muestra como salida a break sin
    // retorno. La duración queda pendiente.
    // Si siguió trabajando, el regreso se estima a la hora normal de break.
    // Si se retiró antes de cumplirse la hora, no se estima regreso.
    const soloSalida = (i) => {
      const repetidas = repetidasSin(0, i, ultimaIdx);
      const estimado = tiempos[i] + BREAK_NORMAL_MIN;
      const siguio = tiempos[ultimaIdx] > estimado;
      const retornoEstimado = siguio ? hhmm(estimado) : '';
      const detalle = siguio
        ? `Se estima el regreso a las ${retornoEstimado} (break de 1 h).`
        : `Se retiró a las ${presentes[ultimaIdx]} sin registrar regreso.`;
      return { ...resultado, repetidas, salidaBreak: presentes[i], retornoEstimado, estado: 'sinRetorno',
        motivo: `Solo tiene registro de salida a break (${presentes[i]}), sin registro de regreso. ${detalle}${notaDe(repetidas)}` };
    };
    const enVentana = (i) => tiempos[i] >= VENTANA_BREAK.desde && tiempos[i] < VENTANA_BREAK.hasta;

    const intermedias = grupos.slice(1, -1);
    if (!intermedias.length) {
      // Sin marcas en medio. Una marca pegada a la salida (p. ej. 06:58 ·
      // 13:01 · 13:05) es una repetición de la salida: no tomó break.
      const repetidas = repetidasSin(0, ultimaIdx);
      return sinBreak(repetidas, notaDe(repetidas));
    }

    // SIGA devuelve horas, no un evento confirmado de break. La atribución es
    // por orden y se muestra como tal.
    const primera = intermedias[0];
    const ultima = intermedias[intermedias.length - 1];
    const salidaBreak = primera.marcas[0];
    if (intermedias.length === 1) {
      const candidata = primera.idx.find(enVentana);
      if (candidata !== undefined) return soloSalida(candidata);
      return revisar(`Marca intermedia ${salidaBreak} fuera del horario habitual de break (${VENTANA_BREAK.texto}) y sin regreso: revisar.`,
        { repetidas: repetidasSin(0, primera.idx[0], ultimaIdx), salidaBreak });
    }
    const retornoBreak = ultima.marcas[ultima.marcas.length - 1];
    const minutosBreak = ultima.fin - primera.inicio;
    const repetidas = repetidasSin(0, primera.idx[0], ultima.idx[ultima.idx.length - 1], ultimaIdx);
    const nota = notaDe(repetidas);
    const excesoBreak = Math.max(0, minutosBreak - BREAK_NORMAL_MIN);
    const datos = { repetidas, salidaBreak, retornoBreak, minutosBreak, excesoBreak };
    if (minutosBreak > BREAK_MAXIMO_MIN) {
      return revisar(`Break de ${salidaBreak} a ${retornoBreak} supera ${BREAK_MAXIMO_MIN / 60} h: revisar las marcas.${nota}`, datos);
    }
    return { ...resultado, ...datos, estado: 'porOrden',
      motivo: `Break por orden de marcas: de ${salidaBreak} a ${retornoBreak}${excesoBreak ? ` (${excesoBreak} min más de 1 h)` : ''}.${nota}` };
  }

  function jornada(fila, marcas, cantidad) {
    const vacio = { entradaJornada: '', salidaJornada: '', jornadaEstado: 'sinRegistro', jornadaMotivo: 'Sin marcaciones' };
    if (!cantidad) return vacio;
    if (cantidad > 1) return { entradaJornada: String(fila.PrimeraMarca || marcas[0] || ''),
      salidaJornada: String(fila.UltimaMarca || (cantidad === marcas.length ? marcas[marcas.length - 1] : '') || ''),
      jornadaEstado: 'porOrden', jornadaMotivo: 'Primera y última marca de la jornada' };
    const revisar = (motivo) => ({ ...vacio, jornadaEstado: 'revisar', jornadaMotivo: motivo });
    const marca = minutos(marcas[0]);
    const entrada = minutos(fila.HoraEntradaProgramada);
    const salida = minutos(fila.HoraSalidaProgramada);
    if (marcas.length !== 1 || marca === null) return revisar('La única marca no tiene una hora válida');
    if (entrada === null || salida === null || entrada === salida) return revisar('Marca única sin horario completo para identificar entrada o salida');
    // Distancia circular para comparar también horarios nocturnos, sin
    // convertir una hora por sí sola en evidencia de una jornada completa.
    const distancia = (a, b) => Math.min(Math.abs(a - b), 1440 - Math.abs(a - b));
    const de = distancia(marca, entrada), ds = distancia(marca, salida);
    if (de === ds) return revisar('Marca única a igual distancia de entrada y salida: requiere revisión');
    const esEntrada = de < ds;
    return { ...vacio, entradaJornada: esEntrada ? marcas[0] : '', salidaJornada: esEntrada ? '' : marcas[0],
      jornadaEstado: esEntrada ? 'entradaProbable' : 'salidaProbable',
      jornadaMotivo: `Solo marcó ${esEntrada ? 'entrada' : 'salida'}; no registró ${esEntrada ? 'salida' : 'entrada'}.` };
  }

  return { analizar };
});
