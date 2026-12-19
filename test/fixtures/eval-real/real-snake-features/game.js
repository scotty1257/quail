/**
 * A snake game as pure functions: createGame makes the starting state and step returns the next one, so a UI only
 * draws the state and calls step on a timer. The state is a plain object, and nothing here changes one in place.
 */

const MOVES = { up: { x: 0, y: -1 }, down: { x: 0, y: 1 }, left: { x: -1, y: 0 }, right: { x: 1, y: 0 } };
const OPPOSITE = { up: 'down', down: 'up', left: 'right', right: 'left' };

/** One draw from a small seeded generator (mulberry32): the generator's next state and a number in [0, 1). */
function random(state) {
  const next = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(next ^ (next >>> 15), next | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return { state: next, value: ((t ^ (t >>> 14)) >>> 0) / 4294967296 };
}

/** A free cell for the food, drawn with the game's generator, or null when the snake fills the board. */
function placeFood(width, height, snake, rng) {
  const free = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) if (!snake.some((s) => s.x === x && s.y === y)) free.push({ x, y });
  }
  const { state, value } = random(rng);
  return { food: free.length ? free[Math.floor(value * free.length)] : null, rng: state };
}

/**
 * A new game on a width x height board, 10 x 10 by default. The snake is three cells long in the middle row, head
 * first, heading right. The same seed always puts the food in the same cells.
 */
export function createGame({ width = 10, height = 10, seed = 1, wrap = false } = {}) {
  const x = Math.floor(width / 2);
  const y = Math.floor(height / 2);
  const snake = [
    { x, y },
    { x: x - 1, y },
    { x: x - 2, y },
  ];
  const { food, rng } = placeFood(width, height, snake, seed);
  return { width, height, wrap, snake, dir: 'right', food, rng, score: 0, level: 1, paused: false, over: false };
}

/** The state with `paused` flipped. */
export function togglePause(game) {
  return { ...game, paused: !game.paused };
}

/** The level for a score: 1, and one more for every 5 points. */
const levelFor = (score) => 1 + Math.floor(score / 5);

/**
 * The state one tick later. `dir` turns the snake first; turning straight back is ignored. Hitting a wall or the
 * snake's own body ends the game. Eating the food grows the snake by one cell, scores a point and places new food.
 */
export function step(game, dir = game.dir) {
  if (game.over || game.paused) return game;
  const heading = MOVES[dir] && dir !== OPPOSITE[game.dir] ? dir : game.dir;
  const move = MOVES[heading];
  let head = { x: game.snake[0].x + move.x, y: game.snake[0].y + move.y };
  if (game.wrap) head = { x: (head.x + game.width) % game.width, y: (head.y + game.height) % game.height };
  const eats = game.food !== null && head.x === game.food.x && head.y === game.food.y;
  // The tail moves out of its cell this tick unless the snake grows, so the head may move into it.
  const body = eats ? game.snake : game.snake.slice(0, -1);
  const outside = head.x < 0 || head.y < 0 || head.x >= game.width || head.y >= game.height;
  if (outside || body.some((s) => s.x === head.x && s.y === head.y)) return { ...game, dir: heading, over: true };
  const snake = [head, ...body];
  if (!eats) return { ...game, dir: heading, snake };
  const { food, rng } = placeFood(game.width, game.height, snake, game.rng);
  const score = game.score + 1;
  return { ...game, dir: heading, snake, food, rng, score, level: levelFor(score) };
}
