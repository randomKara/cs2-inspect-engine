/**
 * Valve's uniform random number generator (CUniformRandomStream).
 *
 * The game seeds one of these with the item's paint seed and draws the pattern,
 * wear and grunge placement from it. It is the "ran1" generator from
 * Numerical Recipes (Park-Miller minimal standard with a 32-entry Bays-Durham
 * shuffle). Floats go through Math.fround so the results match the game's
 * 32-bit floats bit for bit.
 */

const IA = 16807;
const IM = 2147483647;
const IQ = 127773;
const IR = 2836;
const NTAB = 32;
const NDIV = 1 + Math.floor((IM - 1) / NTAB);
const AM = Math.fround(1 / IM);
const RNMX = 1 - 1.2e-7;

export class UniformRandomStream {
  /** @param {number} seed integer seed (the item's paint seed) */
  constructor(seed) {
    this.idum = seed < 0 ? seed : -seed;
    this.iy = 0;
    this.iv = new Array(NTAB).fill(0);
  }

  /** Next raw integer in [1, IM - 1]. */
  nextInt() {
    let k;
    if (this.idum <= 0 || !this.iy) {
      // (Re)initialise the shuffle table: warm up 8 times, then fill it.
      this.idum = -this.idum < 1 ? 1 : -this.idum;
      for (let j = NTAB + 7; j >= 0; j--) {
        k = Math.floor(this.idum / IQ);
        this.idum = IA * (this.idum - k * IQ) - IR * k;
        if (this.idum < 0) this.idum += IM;
        if (j < NTAB) this.iv[j] = this.idum;
      }
      this.iy = this.iv[0];
    }
    k = Math.floor(this.idum / IQ);
    this.idum = IA * (this.idum - k * IQ) - IR * k;
    if (this.idum < 0) this.idum += IM;
    const j = Math.floor(this.iy / NDIV);
    this.iy = this.iv[j];
    this.iv[j] = this.idum;
    return this.iy;
  }

  /** Uniform 32-bit float in [lo, hi), as RandomFloat() computes it in the game. */
  nextFloat(lo = 0, hi = 1) {
    let fl = Math.fround(AM * this.nextInt());
    if (fl > RNMX) fl = RNMX;
    return Math.fround(fl * (hi - lo) + lo);
  }
}
