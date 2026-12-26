import { Link, useParams } from 'react-router-dom';
import { useBoard } from './store';

export default function Details() {
  const { id } = useParams();
  const task = useBoard(state => state.tasks.find(item => item.id === id));
  const toggle = useBoard(state => state.toggle);
  if (!task) return <h1>Task not found</h1>;
  return <main>
    <h1>{task.title}</h1>
    <button onClick={() => toggle(task.id)}>{task.done ? 'Reopen' : 'Complete'}</button>
    <Link to="/">All tasks</Link>
  </main>;
}
