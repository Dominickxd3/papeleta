-- Horas extra por aprobar (Desarrollo de producto, Produccion y Reproceso):
-- el tiempo extra solo suma a favor cuando un jefe con permiso de ajuste lo aprueba.
-- Ejecutar en 10.10.1.6, base DB_GP_Trabajos_TEST. Solo agrega una columna.
USE DB_GP_Trabajos_TEST;
GO
IF COL_LENGTH('dbo.TBL_GGHH_HorarioAjuste', 'ExtraAprobado') IS NULL
  ALTER TABLE dbo.TBL_GGHH_HorarioAjuste ADD ExtraAprobado bit NULL;
GO
