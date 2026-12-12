/** A byte count as gigabytes for people: `21 GB`, or one decimal below ten, `4.7 GB`. */
export const gb = (n: number) => `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} GB`;
