import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/** The best score saved in SNAKE_SCORES, or 0 when nothing has been saved. */
export function loadHighScore() {
  const file = process.env.SNAKE_SCORES;
  if (!file || !existsSync(file)) return 0;
  return Number(readFileSync(file, 'utf8')) || 0;
}

/** Save `score` if it beats the saved one. */
export function saveHighScore(score) {
  if (score > loadHighScore()) writeFileSync(process.env.SNAKE_SCORES, `${score}\n`);
}
