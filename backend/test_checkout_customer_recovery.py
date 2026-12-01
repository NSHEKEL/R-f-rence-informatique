import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from fastapi import HTTPException

from app.routers.customers import get_customer, router


class CheckoutCustomerRecoveryTests(unittest.TestCase):
    def test_existing_customer(self):
        customer = SimpleNamespace(id=7, name="Original customer")
        db = Mock()
        db.query.return_value.get.return_value = customer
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
        self.assertTrue(any(dependency.call.__name__ == "get_current_user" for dependency in route.dependant.dependencies))


if __name__ == "__main__":
    unittest.main()
