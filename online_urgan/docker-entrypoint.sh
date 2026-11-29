#!/usr/bin/env bash
# =============================================================================
# docker-entrypoint.sh — online_urgan loyiha uchun konteyner kirish nuqtasi
# =============================================================================
# 1. Barcha migratsiyalarni bajaradi (bazada jadvallar mavjud bo'lishini ta'minlaydi)
# 2. Statik fayllarni `STATIC_ROOT` ga yig'adi (WhiteNoise uchun)
# 3. Django development server (lokal) yoki gunicorn/daphne (prod) ishga tushiradi
# =============================================================================
set -e

echo ">>> Migratsiyalarni tekshirish / bajarish..."
python manage.py migrate --noinput

echo ">>> Statik fayllarni yig'ish (collectstatic)..."
python manage.py collectstatic --noinput

echo ">>> Serverni ishga tushirish..."
if [ "${DEBUG:-False}" = "True" ]; then
    python manage.py runserver 0.0.0.0:8000
else
    exec gunicorn core.wsgi:application --bind 0.0.0.0:8000 --workers 3
fi