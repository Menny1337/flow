import * as Dialog from '@radix-ui/react-dialog';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';

const talks = [
  { title: 'Urban wildlife', room: 'Auditorium', time: '10:00' },
  { title: 'Night photography', room: 'Studio', time: '14:30' },
];

function Catalog() {
  const [schedule, setSchedule] = useState<string[]>([]);
  return <main>
    <h1>Festival talks</h1>
    {talks.map(talk => <Dialog.Root key={talk.title}>
      <Dialog.Trigger>{talk.title}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="backdrop" style={{ position: 'fixed', inset: 0, background: '#0006' }} />
        <Dialog.Content style={{ position: 'fixed', top: '20%', left: '20%', background: 'white', padding: 24 }}>
          <Dialog.Title>{talk.title}</Dialog.Title>
          <Dialog.Description>{talk.room} at {talk.time}</Dialog.Description>
          {schedule.includes(talk.title)
            ? <Dialog.Close onClick={() => setSchedule(schedule.filter(title => title !== talk.title))}>
                Remove from schedule
              </Dialog.Close>
            : <Dialog.Close onClick={() => setSchedule([...schedule, talk.title])}>
                Add to schedule
              </Dialog.Close>}
          <Dialog.Close>Cancel</Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>)}
    <h2>My schedule</h2>
    <ul>{schedule.map(title => <li key={title}>{title}</li>)}</ul>
  </main>;
}

createRoot(document.getElementById('root')!).render(<Catalog />);
