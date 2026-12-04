(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HorariosMarcaciones = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const TOLERANCIA_CIERRE_MIN = 5;

  function minutos(hora) {
    const match = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(String(hora || '').trim());
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
    return Number(match[1]) * 60 + Number(match[2]);
  }

  function analizar(fila) {
    const marcas = Array.from({ length: 8 }, (_, i) => String(fila[`Marca${i + 1}`] || '').trim());
    const presentes = marcas.filter(Boolean);
    const cantidad = Number(fila.CantidadMarcas) || 0;
    const resultado = { marcas: presentes, cantidad, salidaBreak: '', retornoBreak: '', minutosBreak: null,
      ...jornada(fila, presentes, cantidad) };
    const revisar = (motivo) => ({ ...resultado, estado: 'revisar', motivo });
    if (!cantidad && !presentes.length) return { ...resultado, estado: 'sinRegistro', motivo: 'Sin marcaciones' };
    if (cantidad !== presentes.length) return revisar('No se dispone de todas las marcas del día');
    if (cantidad <= 2) return { ...resultado, estado: 'sinRegistro', motivo: 'No hay dos marcas intermedias para identificar el break' };
    const entrada = minutos(fila.HoraEntradaProgramada);
    const salida = minutos(fila.HoraSalidaProgramada);
    // Dos marcas de cierre casi simultáneas no ocultan un break completo.
    // Las horas originales se conservan y la última sigue siendo la salida.
    const cierre = minutos(marcas[3]);
    const ultima = minutos(marcas[4]);
    const cierreRepetido = cantidad === 5 && entrada !== null && salida !== null &&
      cierre !== null && ultima !== null && ultima >= cierre && ultima - cierre <= TOLERANCIA_CIERRE_MIN &&
      Math.abs(cierre - salida) <= TOLERANCIA_CIERRE_MIN && Math.abs(ultima - salida) <= TOLERANCIA_CIERRE_MIN;
    if (cantidad !== 4 && !cierreRepetido) return revisar('Faltan o sobran marcas para la secuencia de cuatro marcaciones');
    if (entrada !== null && salida !== null && salida <= entrada) return revisar('Turno que cruza medianoche: revisar las marcas');
    const tiempos = marcas.slice(0, 4).map(minutos);
    if (tiempos.some((m) => m === null) || tiempos.some((m, i) => i > 0 && m <= tiempos[i - 1])) {
      return revisar('Las cuatro marcas no forman una secuencia horaria válida');
    }
    // SIGA devuelve horas, no un evento confirmado de break. La atribución es
    // por orden y se muestra como tal; no cambia saldos ni descuentos.
    return { ...resultado, estado: 'porOrden', motivo: cierreRepetido
      ? 'Break identificado por orden. Las dos marcas cercanas al cierre se conservan en el historial.'
      : 'Interpretado por orden: entrada, salida a break, retorno de break y salida',
      salidaBreak: marcas[1], retornoBreak: marcas[2], minutosBreak: tiempos[2] - tiempos[1] };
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
      jornadaMotivo: `Marca única más cercana a la ${esEntrada ? 'entrada' : 'salida'} programada (${esEntrada ? fila.HoraEntradaProgramada : fila.HoraSalidaProgramada}); ${esEntrada ? 'salida' : 'entrada'} sin registrar. Por confirmar` };
  }

  return { analizar };
});
