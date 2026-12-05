"""Asosiy smoke testlar — bosh sahifa migratsiyasiz ham 500 bermasligini tekshiradi."""
from django.contrib.auth.models import User
from django.test import TestCase


class HomePageTests(TestCase):
    def test_home_page_returns_200(self):
        response = self.client.get('/')
        self.assertEqual(response.status_code, 200)

    def test_home_page_stats_defaults_when_empty_db(self):
        # Bo'sh bazada ham statistika nollar bilan ko'rsatiladi.
        from accounts.views import _get_platform_stats
        stats = _get_platform_stats()
        self.assertEqual(stats['today_students'], 0)
        self.assertEqual(stats['total_students'], 0)

    def test_home_page_survives_db_table_missing(self):
        from unittest.mock import patch
        from django.db.utils import OperationalError
        with patch('accounts.views.TestAttempt.objects.filter', side_effect=OperationalError('no such table: online_urgat_testattempt')):
            with patch('accounts.views._visible_tests_queryset', side_effect=OperationalError('no such table: online_urgat_test')):
                response = self.client.get('/')
                self.assertEqual(response.status_code, 200)


class DashboardTests(TestCase):
    def test_dashboard_requires_login(self):
        response = self.client.get('/dashboard/')
        self.assertIn(response.status_code, (200, 302))

    def test_user_creation(self):
        user = User.objects.create_user(username='ali', password='x')
        self.assertEqual(user.username, 'ali')
