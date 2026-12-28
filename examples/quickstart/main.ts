import { distance } from './units'
import './screen.css'

const miles: number = 26.2
const root = document.getElementById('root')!
root.innerHTML = '<main><p>FLOW / 02</p><h1>Distance converter</h1><label>Miles<input type="number" step="0.1" min="0" value="26.2"></label><output></output></main>'
const input = document.querySelector('input')!
const output = document.querySelector('output')!
function update() {
  output.textContent = distance(Number(input.value))
}
output.textContent = distance(miles)
input.addEventListener('input', update)
