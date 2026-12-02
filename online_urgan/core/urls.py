"""
URL configuration for core project.

The `urlpatterns` list routes URLs to views. For more information please see:
    https://docs.djangoproject.com/en/6.1/topics/http/urls/
Examples:
Function views
    1. Add an import:  from my_app import views
    2. Add a URL to urlpatterns:  path('', views.home, name='home')
Class-based views
    1. Add an import:  from other_app.views import Home
    2. Add a URL to urlpatterns:  path('', Home.as_view(), name='home')
Including another URLconf
    1. Import the include() function: from django.urls import include, path
    2. Add a URL to urlpatterns:  path('blog/', include('blog.urls'))
"""
import mimetypes
import os
from pathlib import Path

from django.conf import settings
from django.conf.urls.static import static
from django.contrib import admin
from django.http import FileResponse, Http404, HttpResponse
from django.urls import include, path, re_path
from django.views.decorators.clickjacking import xframe_options_sameorigin
from django.views.static import serve as static_serve

# Shu chegaradan kichik media fayl (PDF/rasm) xotirada o'qilib, oddiy
# `HttpResponse` bilan qaytariladi — ASGI'da `FileResponse` sync iterator
# ogohlantirishini bermaydi. Kattaroq fayllar stream qilinadi.
MEDIA_INLINE_LIMIT = 4 * 1024 * 1024  # 4 MB

urlpatterns = [
    path('admin/', admin.site.urls),
    path('', include('accounts.urls')),

    # Canonical modern URL style
    path('online-urgat/', include(('online_urgat.urls', 'online_urgat'), namespace='online_urgat')),

    # Backward-compatible alias for legacy/underscored URL access to avoid 404s
    path('online_urgat/', include(('online_urgat.urls', 'online_urgat'), namespace='online_urgat_legacy')),
]


# ---------------------------------------------------------------------------
# Media (PDF, rasm, sertifikatlar) va statika uchun servislar
# ---------------------------------------------------------------------------
# MUHIM (tuzatilgan xato):
#   Ilgari bu yerda `serve` ga `insecure=True` argumenti berilgan edi:
#       serve, {'document_root': ..., 'insecure': True}
#   Django'ning `django.views.static.serve` funksiyasi bunday parametrni
#   bilmaydi -> har bir /static/ va /media/ so'rovi 500 bilan yiqilardi:
#       TypeError: serve() got an unexpected keyword argument 'insecure'
#   `insecure` faqat eski `django.conf.urls.static.static()` ichki
#   yordamchisida boshlang'ich qiymat sifatida ishlatilgan; view'ga uzatilmaydi.
#   Endi static uchun WhiteNoise + o'rnatilgan `static()` ishlatiladi, media
#   uchun esa xatosiz, Range (PDF sahifa/seek) qo'llovchi yengil view yozildi.


def _allowed_media_root():
    """Media ildizini haqiqiy yo'lga aylantiradi (Path -> str)."""
    return str(Path(settings.MEDIA_ROOT).resolve())


@xframe_options_sameorigin
def serve_media(request, path):
    """`/media/<path>` fayllarini xavfsiz tarzda qaytaradi.

    • `document_root` doirasidan chiqish (path traversal) bloklanadi;
    • katta PDF fayllar uchun `Accept-Ranges` va `Range` (206) qo'llanadi —
      brauzer PDF'ni butunlay yuklab olmasdan ochadi (trafik tejaladi);
    • fayl `FileResponse` bilan sekundiga `chunk_size` bo'laklarga stream
      qilinadi (xotira yuklamasi past);
    • `X-Frame-Options: SAMEORIGIN` — o'z domenidagi iframe/test sahifasida
      PDF ochilishini bloklamaydi;
    • `Content-Disposition: inline` — brauzer PDF'ni yuklab olish o'rniga
      ochadi.
    """
    root = _allowed_media_root()
    full_path = os.path.abspath(os.path.join(root, path.lstrip('/\\')))
    if os.path.commonpath([root, full_path]) != root:
        raise Http404('Media fayl topilmadi.')
    if not os.path.isfile(full_path):
        raise Http404('Media fayl topilmadi.')

    content_type, _ = mimetypes.guess_type(full_path)
    content_type = content_type or 'application/octet-stream'
    size = os.path.getsize(full_path)
    range_header = request.headers.get('Range', '').strip()

    # PDF fayllarni brauzerda ochish (inline) — yuklab olish oynasiga o'tkazmaslik
    # uchun `Content-Disposition: inline` beriladi.
    if content_type == 'application/pdf':
        response_headers_extra = {'Content-Disposition': 'inline'}
    else:
        response_headers_extra = {}

    if range_header.startswith('bytes=') and size > 0:
        start, _, end = range_header[6:].partition('-')
        try:
            if start:
                start_byte = int(start)
                end_byte = int(end) if end else size - 1
            else:  # "bytes=-N" — oxirgi N bayt
                start_byte = max(0, size - int(end or 0))
                end_byte = size - 1
        except (TypeError, ValueError):
            start_byte, end_byte = 0, size - 1
        start_byte = max(0, min(start_byte, size - 1))
        end_byte = max(start_byte, min(end_byte, size - 1))
        length = end_byte - start_byte + 1
        with open(full_path, 'rb') as fh:
            fh.seek(start_byte)
            body = fh.read(length)
        response = HttpResponse(body, status=206, content_type=content_type)
        response['Content-Range'] = f'bytes {start_byte}-{end_byte}/{size}'
    else:
        # MUHIM: `FileResponse(open(...))` ASGI'da sync iterator uchun
        # "StreamingHttpResponse must consume synchronous iterators"
        # ogohlantirishini chiqaradi (konsolga har so'rovda). Kichik media
        # fayllar uchun to'g'ridan-to'g'ri javob qaytaramiz; katta fayllar
        # uchun `FileResponse` async iteratorda ishlaydi.
        if size <= MEDIA_INLINE_LIMIT:
            with open(full_path, 'rb') as fh:
                body = fh.read()
            response = HttpResponse(body, content_type=content_type)
            length = len(body)
        else:
            response = FileResponse(open(full_path, 'rb'), content_type=content_type)
            length = size

    # `Content-Length` javob hajmiga mos bo'lishi shart (Range uchun bo'lak
    # uzunligi; to'liq javob uchun fayl hajmi).
    response['Content-Length'] = str(length)
    response['Accept-Ranges'] = 'bytes'
    # PDF/rasm bir xil manzilda yangilanmaydi — brauzer keshidan foydalansin
    # (qayta yuklash = kamroq trafik).
    response['Cache-Control'] = 'public, max-age=86400'
    for key, value in response_headers_extra.items():
        response[key] = value
    return response


def _favicon(request):
    """`/favicon.ico` — inline SVG (qo'shimcha HTTP so'rov/404 bo'lmasin)."""
    svg = (
        "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'>"
        "<circle cx='8' cy='8' r='7' fill='#22d3ee'/>"
        "<text x='8' y='11.5' font-size='9' font-family='sans-serif' font-weight='700' "
        "text-anchor='middle' fill='#020817'>M</text></svg>"
    )
    response = HttpResponse(svg, content_type='image/svg+xml')
    response['Cache-Control'] = 'public, max-age=604800'
    return response


urlpatterns += [
    re_path(r'^media/(?P<path>.*)$', serve_media, name='serve_media'),
    # Brauzer har sahifada `/favicon.ico` so'raydi — 404 log shovqini va
    # qo'shimcha so'rovlar bo'lmasin.
    path('favicon.ico', _favicon, name='favicon'),
    # WhiteNoise bilan bir qatorda admin CSS/JS va statik fayllar uchun kafolatlangan zaxira
    re_path(r'^static/(?P<path>.*)$', static_serve, {'document_root': settings.STATIC_ROOT}),
]

# DEBUG rejimida statika ham Django orqali beriladi (WhiteNoise bilan birga).
# `static()` yordamchisi DEBUG=False bo'lganda bo'sh ro'yxat qaytaradi, shu
# sababli bu blok faqat lokal ishlab chiqishda ishlaydi.
if settings.DEBUG:
    urlpatterns += static(settings.STATIC_URL, document_root=settings.STATIC_ROOT)
