import { useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import total from './price.cjs';

const booking = z.object({
  name: z.string().trim().min(2, 'Enter a name'),
  seats: z.coerce.number().int().min(1).max(6, 'Choose up to six seats'),
});

function Workshop() {
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');

  function reserve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const result = booking.safeParse(Object.fromEntries(fields));
    if (!result.success) {
      setError(result.error.issues[0].message);
      return;
    }
    const { name, seats } = result.data;
    setError('');
    setReceipt(`${name}: ${seats} seats, $${total(seats)}`);
  }

  return <main>
    <h1>Pottery workshop</h1>
    <p>Seats cost $25 each. Save 20% for groups of four or more.</p>
    {receipt ? <section>
      <h2>Reservation confirmed</h2>
      <p>{receipt}</p>
      <button onClick={() => setReceipt('')}>New reservation</button>
    </section> : <form onSubmit={reserve}>
      <label>Name<input name="name" /></label>
      <label>Seats<input name="seats" type="number" defaultValue="2" /></label>
      {error && <p role="alert">{error}</p>}
      <button>Reserve</button>
    </form>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<Workshop />);
