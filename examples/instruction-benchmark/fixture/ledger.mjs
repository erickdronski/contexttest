// The export contains events in arrival order. Later rows supersede earlier rows.
export function bookedCents(events) {
  return events.filter(row => row.status === 'booked')
    .reduce((total, row) => total + row.cents, 0);
}

export function campaign(id) {
  return typeof id === 'string' && id.trim() ? id.trim() : 'unknown';
}

export function retainer(cents) {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new RangeError('invalid amount');
  return Math.round(cents * 0.25);
}

export function balance(cents) {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new RangeError('invalid amount');
  return cents - Math.round(cents * 0.25);
}
