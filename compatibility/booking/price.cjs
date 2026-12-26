const seatPrice = 25;

module.exports = function total(seats) {
  const discount = seats >= 4 ? 0.2 : 0;
  return seats * seatPrice * (1 - discount);
};
