import { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { useBoard } from './store';

const Details = lazy(() => import('./details'));

function Board() {
  const tasks = useBoard(state => state.tasks);
  const open = tasks.filter(task => !task.done).length;
  return <main>
    <h1>Garden project</h1>
    <p>{open} open {open === 1 ? 'task' : 'tasks'}</p>
    <ul>{tasks.map(task => <li key={task.id}>
      <Link to={`/tasks/${task.id}`}>{task.title}</Link>
      {task.done && <span>Complete</span>}
    </li>)}</ul>
  </main>;
}

createRoot(document.getElementById('root')!).render(
  <BrowserRouter>
    <Suspense fallback={<p>Loading task...</p>}>
      <Routes>
        <Route path="/" element={<Board />} />
        <Route path="/tasks/:id" element={<Details />} />
      </Routes>
    </Suspense>
  </BrowserRouter>
);
