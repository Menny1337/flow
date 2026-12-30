import { live, shared } from './barrel';
import legacy from './legacy';

export function main() { return [live(), shared, legacy]; }
