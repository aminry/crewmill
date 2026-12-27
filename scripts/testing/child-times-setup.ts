import { afterAll } from 'vitest';
import { installChildTimes } from './child-times.ts';

afterAll(installChildTimes());
