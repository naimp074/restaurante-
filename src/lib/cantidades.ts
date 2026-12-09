/*
 * Cantidades de un producto, que con la cuenta dividida pueden ser fracciones (media pizza, un tercio).
 */

const fraccionesComunes: [number, string][] = [[1 / 2, '½'], [1 / 3, '⅓'], [2 / 3, '⅔'], [1 / 4, '¼'], [3 / 4, '¾'], [1 / 5, '⅕'], [1 / 6, '⅙']];
const CASI_NADA = 0.000001;

/** "2", "½", "1 ½", "⅓"; si no es una fracción conocida, con dos decimales ("0,35"). */
export const textoCantidad = (cantidad: number) => {
  const entero = Math.floor(cantidad + CASI_NADA);
  const resto = cantidad - entero;
  if (resto <= CASI_NADA) return String(entero);
  const comun = fraccionesComunes.find(([valor]) => Math.abs(valor - resto) < 0.005);
  if (comun) return entero > 0 ? `${entero} ${comun[1]}` : comun[1];
  return cantidad.toLocaleString('es-AR', { maximumFractionDigits: 2 });
};

/** "2x Coca-Cola" o, si es una parte, "½ Pizza". */
export const cantidadYProducto = (cantidad: number, nombre: string) =>
  Math.abs(cantidad - Math.round(cantidad)) <= CASI_NADA ? `${Math.round(cantidad)}x ${nombre}` : `${textoCantidad(cantidad)} ${nombre}`;
