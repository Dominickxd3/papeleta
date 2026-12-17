-- Ajustar dia: registrar la marca olvidada (hora real de entrada o salida).
-- Distinto de HoraEntrada / HoraSalida, que corrigen el HORARIO programado.
-- Ejecutar en 10.10.1.6, base DB_GP_Trabajos_TEST. Solo agrega columnas.
USE DB_GP_Trabajos_TEST;
GO
IF COL_LENGTH('dbo.TBL_GGHH_HorarioAjuste', 'MarcaEntrada') IS NULL
  ALTER TABLE dbo.TBL_GGHH_HorarioAjuste ADD MarcaEntrada char(5) NULL;
GO
IF COL_LENGTH('dbo.TBL_GGHH_HorarioAjuste', 'MarcaSalida') IS NULL
  ALTER TABLE dbo.TBL_GGHH_HorarioAjuste ADD MarcaSalida char(5) NULL;
GO
