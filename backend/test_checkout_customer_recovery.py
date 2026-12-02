import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi import HTTPException

from app.routers.customers import get_customer, router


class CheckoutCustomerRecoveryTests(unittest.TestCase):
    def test_existing_customer(self):
        customer = SimpleNamespace(id=7, name="Original customer")
        db = Mock()
        db.query.return_value.get.return_value = customer
        with patch("app.routers.customers.has_permission", return_value=True):
            self.assertIs(get_customer(7, db, SimpleNamespace(id=1)), customer)
        db.query.return_value.get.assert_called_once_with(7)

    def test_deleted_customer(self):
        db = Mock()
        db.query.return_value.get.return_value = None
        with self.assertRaises(HTTPException) as result:
            get_customer(7, db, SimpleNamespace(id=1))
        self.assertEqual(result.exception.status_code, 404)

    def test_lookup_requires_authentication(self):
        route = next(route for route in router.routes if route.path == "/api/customers/{customer_id}" and "GET" in route.methods)
        guard = next(dependency.call for dependency in route.dependant.dependencies if dependency.call.__name__ == "guard")
        for permissions in [set(), {"vente_nouvelle"}, {"clients"}]:
            with patch("app.permissions.has_permission", side_effect=lambda db, user, key: key in permissions):
                if not permissions:
                    with self.assertRaises(HTTPException) as result:
                        guard(Mock(), SimpleNamespace(id=1))
                    self.assertEqual(result.exception.status_code, 403)
                else:
                    self.assertEqual(guard(Mock(), SimpleNamespace(id=1)).id, 1)

    def test_pos_only_lookup_does_not_expose_directory_fields(self):
        db = Mock()
        db.query.return_value.get.return_value = SimpleNamespace(id=7, name="Original", address="Private", credit_limit=500)
        with patch("app.routers.customers.has_permission", return_value=False):
            self.assertEqual(get_customer(7, db, SimpleNamespace(id=1)), {"id": 7, "name": "Original"})


if __name__ == "__main__":
    unittest.main()
