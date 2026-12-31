/**
 * What moves are made of. All of it is part of the API: the moves of this package are made of nothing
 * else, so that they can be copied into a game and changed there.
 */
export * from './body';
export * from './scan';
export * from './path';
export { MoveContext } from './context';
export type { AheadOptions, MoveIntent, MoveTrigger } from './context';
export * from './character_moves';
