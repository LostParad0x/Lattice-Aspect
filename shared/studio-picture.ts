/** ComfyUI stores Studio uploads under content-derived names. Only a run's own record can refer back to one. */
export const validPictureName = (name: unknown): name is string => typeof name === 'string' && /^[a-f0-9]{64}\.(png|jpg|webp)$/.test(name);
export const validStrength = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0.01 && v <= 1;
