// Planted bug: values above max return min instead of max
export const clamp = (n, min, max) => (n < min ? min : n > max ? min : n);
