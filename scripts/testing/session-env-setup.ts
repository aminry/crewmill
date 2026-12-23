// A Vitest setup file: every test file starts without the factory and Paseo
// settings of the session that started the run (session-env.ts).
import process from 'node:process';
import { clearSessionEnv } from './session-env.ts';

clearSessionEnv(process.env);
