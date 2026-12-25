import {
  customerChange,
  JarMove,
  jarStatus,
  lowestBalance,
  plantChange,
} from './jar-math';

const move = (over: Partial<JarMove>): JarMove => ({
  type: 'VISIT',
  given: 0,
  collected: 0,
  quantity: 0,
  customerId: 'c1',
  ...over,
});

describe('jar math', () => {
  // [move, change at the customer, change in the plant]
  it.each([
    ['visit', move({ given: 10, collected: 8 }), 2, -2],
    ['broken at a customer', move({ type: 'DAMAGED', quantity: 3 }), -3, 0],
    [
      'lost in the plant',
      move({ type: 'LOST', quantity: 3, customerId: null }),
      0,
      -3,
    ],
    [
      'new jars',
      move({ type: 'ADDED', quantity: 50, customerId: null }),
      0,
      50,
    ],
  ])('%s', (_name, m, customer, plant) => {
    expect(customerChange(m)).toBe(customer);
    expect(plantChange(m)).toBe(plant);
  });

  it('picks one status, overdue first', () => {
    expect(jarStatus(0, 5, 90)).toBe('clear');
    expect(jarStatus(9, 5, 14)).toBe('overdue');
    expect(jarStatus(9, 5, 13)).toBe('high');
    expect(jarStatus(5, 5, 0)).toBe('ok');
    expect(jarStatus(999, null, 0)).toBe('ok');
  });

  it('finds the lowest point, not just the end', () => {
    expect(lowestBalance(2, [3, -6, 10])).toBe(-1);
    expect(lowestBalance(2, [])).toBe(2);
  });
});
