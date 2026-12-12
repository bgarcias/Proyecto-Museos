import ExcelJS from "exceljs";
import { MAXIMO_CODIGO_ANTERIOR, MENSAJE_CODIGO_ANTERIOR_LARGO, claveCodigoAnterior } from "../codigos";
import { ESTADOS_CONSERVACION, ETIQUETAS_ESTADO_CONSERVACION, ETIQUETA_CATEGORIA, ETIQUETA_ESTADO_CONSERVACION, ETIQUETA_UBICACION_FISICA, ETIQUETA_CODIGO_ANTERIOR, motivoPiezaDuplicada, referenciaFilaArchivo } from "../constantes";
import { MAXIMO_FILAS, MAXIMO_MEGABYTES_ARCHIVO } from "./limitesImportacion";
import { ANIO_MINIMO, anioEnRango, validarAnio } from "../validaciones";
import type { Categoria, EstadoConservacion } from "../tipos";
import { crearIndiceDuplicados, type PiezaComparable } from "./duplicados";

/*
 * Lectura, escritura y validación del Excel de importación de piezas.
 * Sin sesión ni datos: los controladores pasan lo que necesita.
 */

export { MAXIMO_BYTES_ARCHIVO, MAXIMO_FILAS } from "./limitesImportacion";
export const NOMBRE_HOJA_PIEZAS = "Piezas";
export const NOMBRE_ARCHIVO_PLANTILLA = "plantilla-importacion-piezas.xlsx";

export const COLUMNAS_PLANTILLA = [
  "Nombre",
  ETIQUETA_CATEGORIA,
  "Descripción",
  "Año",
  "Material",
  ETIQUETA_ESTADO_CONSERVACION,
  ETIQUETA_UBICACION_FISICA,
  ETIQUETA_CODIGO_ANTERIOR,
] as const;

const COLUMNAS_OBLIGATORIAS = ["Nombre", ETIQUETA_CATEGORIA, ETIQUETA_ESTADO_CONSERVACION];

/** Fila tal como viene del archivo, todo en texto. */
export type FilaCruda = {
  fila: number;
  nombre: string;
  categoria: string;
  descripcion: string;
  anio: string;
  material: string;
  estado: string;
  ubicacion: string;
  codigoAnterior: string;
};

/** Fila válida, ya convertida a los datos de una pieza. Es lo que viaja entre el servidor y la vista previa. */
export type FilaImportacion = {
  fila: number;
  nombre: string;
  categoriaId: string;
  categoriaNombre: string;
  descripcion?: string;
  anio?: number;
  material?: string;
  estadoConservacion: EstadoConservacion;
  ubicacionFisica?: string;
  codigoAnterior?: string;
};

export type ErrorFila = { fila: number; motivo: string };

export type VistaPreviaImportacion = {
  validas: FilaImportacion[];
  errores: ErrorFila[];
  /** Cuántas de las filas con error lo son por ser piezas duplicadas. */
  duplicadas: number;
};

/** Lo que ya hay registrado en el museo de destino y sirve para detectar repetidas. */
export type PiezasDelMuseo = {
  codigosAnteriores: Set<string>;
  piezas: PiezaComparable[];
};

/** Resultado de revalidar en el servidor: las filas que se pueden insertar y cuántas se omitieron por duplicadas. */
export type FilasConfirmadas = { nuevas: FilaImportacion[]; omitidas: number };

function normalizar(valor: string): string {
  return valor.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Texto de una celda, sea cual sea su tipo (texto, número, fecha, texto con formato o fórmula). */
function textoDeCelda(valor: unknown): string {
  if (valor === null || valor === undefined) return "";
  if (typeof valor === "string") return valor.trim();
  if (typeof valor === "number" || typeof valor === "boolean") return String(valor);
  // Fecha de Excel: día de calendario guardado como UTC, se toma sin desplazarlo por zona.
  if (valor instanceof Date) return valor.toISOString().slice(0, 10);
  if (typeof valor === "object") {
    const objeto = valor as Record<string, unknown>;
    if (Array.isArray(objeto.richText)) {
      return (objeto.richText as { text: string }[]).map((r) => r.text).join("").trim();
    }
    if ("result" in objeto) return textoDeCelda(objeto.result);
    if ("text" in objeto) return textoDeCelda(objeto.text);
  }
  return "";
}

/** Genera el .xlsx de la plantilla: hoja "Piezas" solo con encabezados y hoja "Instrucciones". */
export async function generarArchivoPlantilla(categorias: Categoria[]): Promise<Uint8Array> {
  const libro = new ExcelJS.Workbook();

  const piezas = libro.addWorksheet(NOMBRE_HOJA_PIEZAS);
  piezas.addRow([...COLUMNAS_PLANTILLA]);
  piezas.getRow(1).font = { bold: true };
  piezas.columns = COLUMNAS_PLANTILLA.map((nombre) => ({ width: Math.max(nombre.length + 4, 16) }));

  const instrucciones = libro.addWorksheet("Instrucciones");
  instrucciones.columns = [{ width: 60 }];
  const filas: string[] = [
    "Instrucciones",
    "Complete la hoja Piezas desde la fila 2. No cambie los encabezados de la fila 1.",
    "",
    "Columnas obligatorias",
    ...COLUMNAS_OBLIGATORIAS,
    "",
    "Categorías válidas",
    ...categorias.map((c) => c.nombre),
    "",
    "Estados de conservación válidos",
    ...ESTADOS_CONSERVACION.map((e) => ETIQUETAS_ESTADO_CONSERVACION[e]),
    "",
    `El año, si se indica, debe ser un número entero entre ${ANIO_MINIMO} y el año actual.`,
    `El código anterior es opcional, de máximo ${MAXIMO_CODIGO_ANTERIOR} caracteres. El sistema asigna el código de cada pieza.`,
    `El archivo debe ser .xlsx, de máximo ${MAXIMO_MEGABYTES_ARCHIVO} MB y de máximo ${MAXIMO_FILAS} filas.`,
  ];
  for (const f of filas) instrucciones.addRow([f]);
  for (const titulo of ["Instrucciones", "Columnas obligatorias", "Categorías válidas", "Estados de conservación válidos"]) {
    const fila = filas.indexOf(titulo) + 1;
    instrucciones.getRow(fila).font = { bold: true };
  }

  const buffer = await libro.xlsx.writeBuffer();
  return new Uint8Array(buffer as ArrayBuffer);
}

export type LecturaArchivo =
  | { ok: true; filas: FilaCruda[] }
  | { ok: false; motivo: "formato" | "demasiadas_filas" };

/** Lee el .xlsx. Los encabezados de la hoja Piezas deben coincidir con los de la plantilla. */
export async function leerArchivoPiezas(contenido: ArrayBuffer): Promise<LecturaArchivo> {
  const libro = new ExcelJS.Workbook();
  try {
    await libro.xlsx.load(contenido);
  } catch {
    return { ok: false, motivo: "formato" };
  }
  const hoja = libro.getWorksheet(NOMBRE_HOJA_PIEZAS);
  if (!hoja) return { ok: false, motivo: "formato" };

  const encabezados = COLUMNAS_PLANTILLA.map((_, i) => normalizar(textoDeCelda(hoja.getRow(1).getCell(i + 1).value)));
  const coincide = COLUMNAS_PLANTILLA.every((nombre, i) => encabezados[i] === normalizar(nombre));
  if (!coincide) return { ok: false, motivo: "formato" };

  const filas: FilaCruda[] = [];
  hoja.eachRow({ includeEmpty: false }, (fila, numero) => {
    if (numero === 1) return;
    const celdas = COLUMNAS_PLANTILLA.map((_, i) => textoDeCelda(fila.getCell(i + 1).value));
    if (celdas.every((c) => c === "")) return; // fila vacía
    filas.push({
      fila: numero,
      nombre: celdas[0],
      categoria: celdas[1],
      descripcion: celdas[2],
      anio: celdas[3],
      material: celdas[4],
      estado: celdas[5],
      ubicacion: celdas[6],
      codigoAnterior: celdas[7],
    });
  });
  if (filas.length > MAXIMO_FILAS) return { ok: false, motivo: "demasiadas_filas" };
  return { ok: true, filas };
}

/**
 * Valida cada fila: obligatorios, categoría existente, estado y año válidos. Si hay código anterior,
 * de largo permitido, no registrado en el museo y no repetido en el archivo.
 */
export function validarFilasPiezas(
  filas: FilaCruda[],
  categorias: Categoria[],
  delMuseo: PiezasDelMuseo,
): VistaPreviaImportacion {
  const validas: FilaImportacion[] = [];
  const errores: ErrorFila[] = [];
  let duplicadas = 0;
  const codigosAnterioresDelMuseo = delMuseo.codigosAnteriores;
  const indice = crearIndiceDuplicados(delMuseo.piezas);
  const codigosVistos = new Map<string, number>(); // código anterior normalizado -> fila donde apareció primero

  for (const f of filas) {
    const motivos: string[] = [];
    if (!f.nombre) motivos.push("Falta el nombre");
    if (!f.categoria) motivos.push("Falta la categoría");
    if (!f.estado) motivos.push("Falta el estado de conservación");

    const categoria = f.categoria
      ? categorias.find((c) => normalizar(c.nombre) === normalizar(f.categoria))
      : undefined;
    if (f.categoria && !categoria) motivos.push(`La categoría "${f.categoria}" no existe`);

    const estado = f.estado
      ? ESTADOS_CONSERVACION.find((e) => e === normalizar(f.estado))
      : undefined;
    if (f.estado && !estado) motivos.push(`El estado "${f.estado}" no es válido (Bueno, Regular o Malo)`);

    const validacionAnio = validarAnio(f.anio);
    if (!validacionAnio.ok) motivos.push(validacionAnio.error);
    const anio = validacionAnio.ok ? validacionAnio.anio : undefined;

    if (f.codigoAnterior) {
      if (f.codigoAnterior.length > MAXIMO_CODIGO_ANTERIOR) {
        motivos.push(MENSAJE_CODIGO_ANTERIOR_LARGO);
      } else {
        const clave = claveCodigoAnterior(f.codigoAnterior);
        if (codigosAnterioresDelMuseo.has(clave)) motivos.push("El código anterior ya está registrado en el museo");
        const primera = codigosVistos.get(clave);
        if (primera !== undefined) motivos.push(`El código anterior está repetido en el archivo (fila ${primera})`);
        else codigosVistos.set(clave, f.fila);
      }
    }

    // Sin código anterior, la identidad de la pieza es su nombre (y, si es casi igual, categoría, año y material)
    let esDuplicada = false;
    if (!f.codigoAnterior && f.nombre && categoria) {
      const coincide = indice.buscar({ nombre: f.nombre, categoriaId: categoria.id, anio, material: f.material });
      if (coincide !== null) {
        motivos.push(motivoPiezaDuplicada(coincide));
        esDuplicada = true;
      }
    }

    if (motivos.length > 0 || !categoria || !estado) {
      if (esDuplicada) duplicadas++;
      errores.push({ fila: f.fila, motivo: motivos.join(". ") });
      continue;
    }
    indice.agregar({ referencia: referenciaFilaArchivo(f.fila), nombre: f.nombre, categoriaId: categoria.id, anio, material: f.material });
    validas.push({
      fila: f.fila,
      nombre: f.nombre,
      categoriaId: categoria.id,
      categoriaNombre: categoria.nombre,
      descripcion: f.descripcion || undefined,
      anio,
      material: f.material || undefined,
      estadoConservacion: estado,
      ubicacionFisica: f.ubicacion || undefined,
      codigoAnterior: f.codigoAnterior || undefined,
    });
  }
  return { validas, errores, duplicadas };
}

/**
 * Revalida filas que vuelven del cliente (ya son datos de pieza, no texto crudo). Devuelve null si alguna
 * es inválida. Las que resultan duplicadas (por nombre, sin código anterior) no invalidan el envío: se omiten
 * y se cuentan, porque pudieron registrarse después de la vista previa.
 */
export function filasConfirmadasSonValidas(
  filas: FilaImportacion[],
  categorias: Categoria[],
  delMuseo: PiezasDelMuseo,
): FilasConfirmadas | null {
  if (filas.length === 0 || filas.length > MAXIMO_FILAS) return null;
  const vistos = new Set<string>();
  const indice = crearIndiceDuplicados(delMuseo.piezas);
  const nuevas: FilaImportacion[] = [];
  let omitidas = 0;
  for (const f of filas) {
    const nombre = typeof f.nombre === "string" ? f.nombre.trim() : "";
    if (!nombre) return null;
    if (!categorias.some((c) => c.id === f.categoriaId)) return null;
    if (!(ESTADOS_CONSERVACION as readonly string[]).includes(f.estadoConservacion)) return null;
    if (f.anio !== undefined && !anioEnRango(f.anio)) return null;
    let codigoAnterior = "";
    if (f.codigoAnterior !== undefined) {
      if (typeof f.codigoAnterior !== "string") return null;
      codigoAnterior = f.codigoAnterior.trim();
      if (codigoAnterior.length > MAXIMO_CODIGO_ANTERIOR) return null;
      if (codigoAnterior) {
        const clave = claveCodigoAnterior(codigoAnterior);
        if (delMuseo.codigosAnteriores.has(clave) || vistos.has(clave)) return null;
        vistos.add(clave);
      }
    }
    const material = typeof f.material === "string" ? f.material : undefined;
    if (!codigoAnterior && indice.buscar({ nombre, categoriaId: f.categoriaId, anio: f.anio, material }) !== null) {
      omitidas++;
      continue;
    }
    indice.agregar({ referencia: referenciaFilaArchivo(f.fila), nombre, categoriaId: f.categoriaId, anio: f.anio, material });
    nuevas.push(f);
  }
  return { nuevas, omitidas };
}
