/**
 * What is left of Nova's server-side voice: cutting a streaming reply into
 * sentences the phone can speak one at a time, cleaned of what reads but does
 * not say. The synthesis and the listening happen on the phone (ADR 0040).
 */
export * from './sentences.js';
