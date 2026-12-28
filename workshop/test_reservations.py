import unittest
from unittest.mock import patch

import reservations


def request(name, count=2, parent="", cpus=()):
    return {
        "unit": name,
        "parent": parent,
        "cpus": list(cpus),
        "allowed": list(cpus[:1]),
        "cores": count,
        "smt": "off",
        "ttl": 60,
        "until": float("inf"),
    }


class Allocation(unittest.TestCase):
    groups = tuple((i, i + 8) for i in range(8))

    def test_isolate_nonadjacent_siblings_and_restore(self):
        first = request("first", 1, cpus=(6, 14))
        second = request("second")
        cpus, allowed, _ = reservations.allocate(self.groups, [first, second], 1)
        self.assertEqual(cpus, [5, 13, 7, 15])
        self.assertEqual(allowed, [5, 7])
        second["cpus"] = cpus
        with patch("reservations.pin") as pin:
            reservations.ordinary(self.groups, [first, second])
            self.assertEqual(pin.call_count, 4)
            for call in pin.call_args_list:
                self.assertEqual(call.args[1], set(range(16)) - {5, 6, 7, 13, 14, 15})
            reservations.ordinary(self.groups, [])
            self.assertEqual(pin.call_args.args[1], set(range(16)))

    def test_fifo_no_backfill(self):
        busy = request("busy", 3, cpus=(5, 13, 6, 14, 7, 15))
        queue = [busy, request("large"), request("small", 1)]
        self.assertIsNone(reservations.allocate(self.groups, queue, 1))
        self.assertIsNone(reservations.allocate(self.groups, queue, 2))
        self.assertIsNotNone(reservations.allocate(self.groups, queue[1:], 0))

    def test_lease_serializes_commands_independently_of_queue(self):
        lease = request("lease", 1, cpus=(7, 15))
        jobs = [request("a", parent="lease"), request("b", parent="lease")]
        queue = [lease, request("large", 4), *jobs]
        self.assertEqual(
            reservations.allocate(self.groups, queue, 2)[:2], ([7, 15], [7])
        )
        self.assertIsNone(reservations.allocate(self.groups, queue, 3))
        with self.assertRaises(ValueError):
            reservations.allocate(self.groups, jobs, 0)
        lease["until"] = 0
        with self.assertRaises(ValueError):
            reservations.allocate(self.groups, queue, 2)


if __name__ == "__main__":
    unittest.main()
