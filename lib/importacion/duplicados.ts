import { paraComparar } from "../busquedaTexto";

/*
 * Regla de piezas duplicadas al importar (solo para filas sin código anterior), dentro de un museo.
 * Función pura: sin sesión ni datos.
 */

/** Datos de una pieza que importan para comparar. `referencia` es cómo se nombra en el motivo del error. */
export type PiezaComparable = {
  referencia: string;
  nombre: string;
  categoriaId: string;
  anio?: number;
  material?: string;
};

export type CandidataDuplicado = Omit<PiezaComparable, "referencia">;

type Entrada = { referencia: string; nombre: string; anio?: number; material: string };

/** Recorta, une espacios repetidos y quita mayúsculas y tildes. */
export function normalizarTexto(valor: string): string {
  return paraComparar(valor.replace(/\s+/g, " ").trim());
}

/** True si los textos se diferencian en exactamente una letra puesta, quitada o cambiada. */
function distanciaEsUno(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

export type IndiceDuplicados = {
  /** Referencia de la pieza que ya ocupa esa identidad, o null si la candidata es nueva. */
  buscar: (candidata: CandidataDuplicado) => string | null;
  agregar: (pieza: PiezaComparable) => void;
};

/** Índice por nombre normalizado y por categoría, para no comparar cada fila contra todas las piezas. */
export function crearIndiceDuplicados(piezas: PiezaComparable[]): IndiceDuplicados {
  const porNombre = new Map<string, string>();
  const porCategoria = new Map<string, Entrada[]>();

  function agregar(p: PiezaComparable) {
    const nombre = normalizarTexto(p.nombre);
    if (!porNombre.has(nombre)) porNombre.set(nombre, p.referencia);
    const lista = porCategoria.get(p.categoriaId) ?? [];
    lista.push({ referencia: p.referencia, nombre, anio: p.anio, material: normalizarTexto(p.material ?? "") });
    porCategoria.set(p.categoriaId, lista);
  }

  function buscar(c: CandidataDuplicado): string | null {
    const nombre = normalizarTexto(c.nombre);
    const igual = porNombre.get(nombre);
    if (igual !== undefined) return igual;

    // Nombre casi igual: exige categoría, año y material con valor y coincidentes
    const material = normalizarTexto(c.material ?? "");
    if (c.anio === undefined || !material) return null;
    for (const e of porCategoria.get(c.categoriaId) ?? []) {
      if (Math.abs(e.nombre.length - nombre.length) > 1) continue;
      if (e.anio !== c.anio || e.material !== material) continue;
      if (distanciaEsUno(e.nombre, nombre)) return e.referencia;
    }
    return null;
  }

  for (const p of piezas) agregar(p);
  return { buscar, agregar };
}
