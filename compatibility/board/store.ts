import { create } from 'zustand';

type Task = { id: string; title: string; done: boolean };
type Board = {
  tasks: Task[];
  toggle: (id: string) => void;
};

export const useBoard = create<Board>(set => ({
  tasks: [
    { id: '17', title: 'Order plants', done: false },
    { id: '24', title: 'Book delivery', done: false },
  ],
  toggle: id => set(state => ({
    tasks: state.tasks.map(task => task.id === id ? { ...task, done: !task.done } : task),
  })),
}));
