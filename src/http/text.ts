import { z } from 'zod';

/** Text that PostgreSQL can store. It refuses null bytes and broken Unicode, which would be a 500. */
export const storableText = () =>
  z.string().refine((text) => text.isWellFormed() && !text.includes('\0'), 'contains characters that cannot be stored');
