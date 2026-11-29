import type { createConnection } from 'mcp-accessibility-scanner';
import type { createConnection as implementation } from '../../src/index.js';

// Check both directions: a consumer can call every supported overload, and
// nothing is advertised that the implementation cannot return.
type Assignable<To, From extends To> = From;
export type AcceptsPublicCalls = Assignable<typeof createConnection, typeof implementation>;
export type AdvertisesRuntimeCalls = Assignable<typeof implementation, typeof createConnection>;
