"""WhiteNoise uchun ASGI-xavfsiz o'ram.

Muammo
------
WhiteNoise 6.x statik faylni `FileResponse(sync_file)` bilan qaytaradi.
ASGI (daphne) rejimida Django buni ko'ra olmaydi va har bir statik so'rovda
konsolga ogohlantirish yozadi:

    builtins.Warning: StreamingHttpResponse must consume synchronous
    iterators in order to serve them asynchronously. Use an asynchronous
    iterator instead.

`live_room.js` / `live_room.css` / admin CSS har sahifada yuklanadi, ya'ni bu
ogohlantirish doimiy log shovqini bo'lardi.

Yechim
------
WhiteNoise'ning sarlavhalar (Content-Type, Content-Encoding, Cache-Control,
ETag, Range) va siqilgan fayl tanlovi saqlanadi — faqat javob tanasi
`HttpResponse` orqali beriladi. Statik fayllar kichik (yuzlab KB) va brauzer
tomonidan uzoq muddat keshlanadi, shu sababli xotira yuklamasi sezilmaydi;
streaming esa butunlay olib tashlanadi.
"""

import logging

from django.conf import settings
from django.http import HttpResponse
from whitenoise.middleware import WhiteNoiseMiddleware

logger = logging.getLogger(__name__)


class QuietWhiteNoiseMiddleware(WhiteNoiseMiddleware):
    """`WhiteNoiseMiddleware` + ASGI ogohlantirishsiz statik javob.

    Agar `STATIC_ROOT` (masalan `staticfiles/`) hali mavjud bo'lmasa
    (collectstatic ishga tushirilmagan bo'lsa), WhiteNoise
    "No directory at: ..." UserWarning chiqaradi. Bu ogohlantirish
    bu yerda bir marta yozib, jimgina 404 ga o'tkaziladi.
    """

    def __init__(self, get_response=None):
        # MUHIM: `WhiteNoiseMiddleware.__init__` `STATIC_ROOT`ni o'qishdan OLDIN
        # papkani yaratamiz — aks holda WhiteNoise o'zi
        # "No directory at: .../staticfiles/" UserWarning chiqaradi
        # (Django asgi handler ichidan base.py:63 satrida ko'rinardi).
        if settings.STATIC_ROOT and not settings.STATIC_ROOT.is_dir():
            try:
                settings.STATIC_ROOT.mkdir(parents=True, exist_ok=True)
            except OSError:
                pass
            else:
                logger.warning(
                    "STATIK FAYLLAR TOPILMADI: %s yaratildi, lekin BO'SH. "
                    "`python manage.py collectstatic --noinput` buyrug'ini ishga tushiring "
                    "(railway.toml startCommand buni har deploy'da bajarmoqda).",
                    settings.STATIC_ROOT,
                )
        super().__init__(get_response)

    @staticmethod
    def serve(static_file, request):
        response = static_file.get_response(request.method, request.META)
        status = int(response.status)

        body = b''
        file_obj = getattr(response, 'file', None)
        if file_obj is not None:
            # 304/HEAD javoblarida tana bo'lmaydi — `read()` xavfsiz.
            try:
                body = file_obj.read() or b''
            except (AttributeError, OSError, ValueError):
                body = b''

        http_response = HttpResponse(body, status=status)
        # WhiteNoise standart Content-Type'ni o'zi qo'yadi.
        del http_response['Content-Type']
        for key, value in response.headers:
            http_response[key] = value
        return http_response
