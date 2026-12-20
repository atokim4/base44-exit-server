import { format } from 'jsr:@std/datetime';
export const stamp = () => format(new Date(), 'HH:mm');
