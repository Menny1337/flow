export function distance(miles: number): string {
  return (miles * 1.609344).toFixed(2) + ' km'
}
