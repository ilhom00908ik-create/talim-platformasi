import io
import json
import logging
from functools import wraps

import requests
from django.conf import settings
from django.contrib import messages
from django.contrib.auth import authenticate, login
from django.contrib.auth.decorators import login_required
from django.contrib.auth.forms import AuthenticationForm, UserCreationForm
from django.core.files.base import ContentFile
from django.db import transaction
from django.shortcuts import redirect, render, get_object_or_404
from django.utils import timezone

from PIL import Image, ImageOps, UnidentifiedImageError

from .forms import (
    AnswerKeyForm,
    TeacherRegistrationForm,
    TestForm,
    TestQuestionForm,
    validate_question_file,
)
from .models import Course, Enrollment, LiveLesson, TeacherApplication, TeacherCertificate, Test, TestAttempt, TestQuestion


MAX_SHARED_QUESTIONS = 200  # Bitta umumiy faylli testdagi maksimal savollar soni
SHARED_PREVIEW_SIZE = (1400, 2400)  # Rasm preview'ining maksimal o'lchami (px)

# `print()` o'rniga logger: production'da DEBUG darajasi sukut bo'yicha
# yozilmaydi (settings.LOGGING -> WARNING), ya'ni loglar shovqin qilmaydi.
logger = logging.getLogger(__name__)


def build_shared_preview(uploaded_file, model_with_shared_file):
    """Yuklangan rasm uchun kichik nusxa (preview) yaratadi.

    Nima uchun kerak? Butun test uchun bitta rasm yuklanganda uning o'lchami
    bir necha MB bo'lishi mumkin. O'qituvchi kalit sahifasida va talaba test
    ishlash sahifasida katta faylni har safar yuklab olmasligi uchun
    EXIF bo'yicha to'g'rilangan, siqilgan nusxa saqlanadi. PDF bilan
    iframe orqali ishlaymiz, shuning uchun preview faqat rasmlar uchun.
    """
    if not uploaded_file:
        return model_with_shared_file

    if not str(uploaded_file.name).lower().endswith(Test.SHARED_IMAGE_EXTENSIONS):
        # Yangi PDF yuklandi — eski rasm preview'i endi keraksiz
        if model_with_shared_file.shared_preview:
            model_with_shared_file.shared_preview.delete(save=False)
            model_with_shared_file.shared_preview = None
        return model_with_shared_file

    try:
        uploaded_file.seek(0)
        image = Image.open(uploaded_file)
        image = ImageOps.exif_transpose(image)
        if image.mode not in ('RGB', 'L'):
            image = image.convert('RGB')
        image.thumbnail(SHARED_PREVIEW_SIZE, Image.LANCZOS)
        buffer = io.BytesIO()
        fmt = 'PNG' if image.mode == 'L' else 'JPEG'
        image.save(buffer, format=fmt, quality=82, optimize=True)
        buffer.seek(0)
    except (UnidentifiedImageError, OSError) as exc:
        raise ValueError('Rasmni o\'qib bo\'lmadi. Boshqa fayl yuklang.') from exc
    finally:
        try:
            uploaded_file.seek(0)
        except (AttributeError, OSError):
            pass

    name = f"test_{model_with_shared_file.pk or 'new'}_{timezone.now():%Y%m%d%H%M%S}.{'png' if fmt == 'PNG' else 'jpg'}"
    if model_with_shared_file.shared_preview:
        model_with_shared_file.shared_preview.delete(save=False)
    model_with_shared_file.shared_preview.save(name, ContentFile(buffer.read()), save=False)
    return model_with_shared_file


# O'qituvchi kabinetiga kirish uchun yagona haqiqat manbai.
# Faqat TASDIQLANGAN ariza (is_approved=True) yoki superuser ruxsat oladi.
# Ariza topshirilmagan foydalanuvchi `TeacherApplication` obyektiga ega emas,
# shu sababli avvalgi `bool(application)` sharti ularni ham o'tkazib yuborardi.
def teacher_allowed(user):
    if not user or not user.is_authenticated:
        return False
    application = get_teacher_application(user)
    return bool(application is not None and application.is_approved) or bool(getattr(user, 'is_superuser', False))


def get_teacher_application(user):
    if not user or not user.is_authenticated:
        return None

    # Har doim bazadan yangi holatni o'qiymiz: bot/admin tomonidan tasdiqlangandan
    # keyin sessiondagi eski (cache qilingan) ariza reload bo'lmasligi kerak.
    application = TeacherApplication.objects.filter(user=user).first()
    if application is not None:
        return application

    # Ariza hali yaratilmagan bo'lsa, prefetch qilingan nusxaga tayanamiz.
    return getattr(user, 'teacherapplication', None)


def teacher_application_status(user):
    if not user or not user.is_authenticated:
        return 'guest'

    application = get_teacher_application(user)
    if application and application.is_approved:
        return 'approved'
    if application:
        return 'pending'
    if getattr(user, 'is_superuser', False):
        return 'approved'
    return 'not_applied'


def teacher_redirect_for(user):
    """Foydalanuvchini holatiga qarab qayerga yuborish kerakligi.

    • approved -> o'qituvchi kabineti (bot tasdiqlagan ustoz darhol kiradi)
    • pending  -> ariza tasdiqlanishini kutish sahifasi
    • boshqa   -> ariza topshirish sahifasi
    Holat har safar bazadan olinadi, shuning uchun admin/bot tasdiqlagach
    foydalanuvchi qayta login qilmasdan ham to'g'ri joyga tushadi.
    """
    status = teacher_application_status(user)
    if status == 'approved':
        return 'online_urgat:teacher_dashboard'
    if status == 'pending':
        return 'online_urgat:teacher_pending'
    return 'online_urgat:teacher_register'


def teacher_required(view_func):
    """O'qituvchi paneli/amallari uchun qat'iy darvoza.

    `@login_required` dan keyin ishlaydi: login qilmagan foydalanuvchi avval
    login sahifasiga, login qilgan-u tasdiqlanmagan foydalanuvchi esa
    ariza/kutish sahifasiga yo'naltiriladi. Shu bilan `/online-urgat/dashboard/`
    va boshqa o'qituvchi URL'lari begona odamga ochilmaydi.
    """
    @wraps(view_func)
    def _wrapped(request, *args, **kwargs):
        if not teacher_allowed(request.user):
            messages.warning(
                request,
                'Bu bo\'lim faqat tasdiqlangan o\'qituvchilar uchun.'
                if teacher_application_status(request.user) == 'pending'
                else 'O\'qituvchi kabineti uchun avval ariza topshiring.',
            )
            return redirect(teacher_redirect_for(request.user))
        return view_func(request, *args, **kwargs)
    return _wrapped


@login_required(login_url='/online-urgat/login/')
def teacher_register_view(request):
    if teacher_allowed(request.user):
        return redirect('online_urgat:teacher_dashboard')

    if TeacherApplication.objects.filter(user=request.user).exists():
        return redirect('online_urgat:teacher_pending')

    if request.method == 'POST':
        form = TeacherRegistrationForm(request.POST, request.FILES)
        if form.is_valid():
            teacher_app = form.save(commit=False)
            teacher_app.user = request.user
            teacher_app.save()

            files = request.FILES.getlist('certificate_pdf')
            certificate = form.cleaned_data.get('certificate_pdf')
            if certificate and certificate not in files:
                files.append(certificate)
            for file in files:
                TeacherCertificate.objects.create(teacher=teacher_app, file=file)

            send_telegram_notification(teacher_app)
            return redirect('online_urgat:teacher_pending')
    else:
        form = TeacherRegistrationForm()

    return render(request, 'online_urgat/register_teacher.html', {'form': form})


@login_required(login_url='/online-urgat/login/')
@teacher_required
def teacher_dashboard_view(request):
    application = get_teacher_application(request.user)
    courses = Course.objects.filter(teacher=request.user).order_by('-created_at')
    tests = Test.objects.filter(teacher=request.user).order_by('-created_at')
    live_lessons = LiveLesson.objects.filter(teacher=request.user).order_by('-created_at')
    attempts = TestAttempt.objects.filter(test__teacher=request.user).select_related('student', 'test').order_by('-submitted_at')

    return render(request, 'online_urgat/teacher_dashboard.html', {
        'application': application,
        'courses': courses,
        'tests': tests,
        'live_lessons': live_lessons,
        'attempts': attempts,
        'test_form': TestForm(),
        'question_form': TestQuestionForm(),
    })


@login_required(login_url='/online-urgat/login/')
@teacher_required
def create_live_lesson(request):
    if request.method == 'POST':
        title = (request.POST.get('title') or '').strip()
        subject = (request.POST.get('subject') or '').strip()
        stream_url = (request.POST.get('stream_url') or '').strip()
        course_id = request.POST.get('course_id')

        if title:
            course = None
            if course_id:
                course = get_object_or_404(Course, id=course_id, teacher=request.user)
            LiveLesson.objects.create(
                teacher=request.user,
                course=course,
                title=title,
                subject=subject or 'Umumiy dars',
                stream_url=stream_url or None,
                is_live=False,
            )

    return redirect('online_urgat:teacher_dashboard')


def login_view(request):
    """O'qituvchi kabineti kirishi.

    `?next=` (masalan `/online-urgat/live/2/join/`) saqlanadi: kirgandan keyin
    foydalanuvchi aynan o'sha sahifaga qaytadi. Noto'g'ri shakllangan `next`
    (masalan `l=/...`) e'tiborsiz qoldirilib, rolga mos kabinetga yuboriladi —
    404 yuzaga kelmaydi.
    """
    if request.user.is_authenticated:
        return redirect(_next_url(request, _landing_after_login(request.user)))

    if request.method == 'POST':
        form = AuthenticationForm(request, data=request.POST)
        if form.is_valid():
            user = form.get_user()
            login(request, user)
            return redirect(_next_url(request, _landing_after_login(user)))
    else:
        form = AuthenticationForm()
    return render(request, 'online_urgat/login.html', {
        'form': form,
        'next': _raw_next(request),
    })


def _raw_next(request):
    """`next` qiymatini xavfsiz ko'rinishga keltiradi (faqat lokal yo'l)."""
    value = (request.POST.get('next') or request.GET.get('next') or '').strip()
    if not value:
        return ''
    if '://' in value:
        from urllib.parse import urlparse

        parsed = urlparse(value)
        value = parsed.path or '/'
        if parsed.query:
            value += '?' + parsed.query
    if not value.startswith('/') or value.startswith('//'):
        return ''
    return value


def _next_url(request, fallback):
    """Xavfsiz `next` yoki fallback URL nomi/manzilini qaytaradi."""
    from django.utils.http import url_has_allowed_host_and_scheme

    next_url = _raw_next(request)
    if next_url and url_has_allowed_host_and_scheme(
        next_url,
        allowed_hosts={request.get_host()},
        require_https=request.is_secure(),
    ):
        return next_url
    return fallback


def next_compat_redirect(request, target=''):
    """Buzilgan `.../l=/<manzil>` havolalarini to'g'ri login'ga yo'naltiradi.

    Muammo: login talab qilingan havola noto'g'ri shakllanib
    `/online-urgat/l=/online-urgat/live/2/join/` ko'rinishida ochilardi va 404
    qaytarardi. Endi bunday havola login sahifasiga `?next=<haqiqiy manzil>`
    bilan yo'naltiriladi — foydalanuvchi kirgach aynan darsga tushadi.
    """
    from urllib.parse import urlencode

    raw = (target or '').strip().strip('/')
    if not raw:
        return redirect('login')
    if '://' in raw:
        from urllib.parse import urlparse

        parsed = urlparse(raw)
        raw = (parsed.path or '').lstrip('/')
        if parsed.query:
            raw += '?' + parsed.query
    if raw.startswith('l='):
        raw = raw[2:].lstrip('/')
    next_path = '/' + raw.lstrip('/')
    # `path` konverteri oxirgi `/`ni yo'qotadi — qayta qo'shamiz (APPEND_SLASH
    # orqali ortiqcha 301 bo'lmasin).
    if not next_path.endswith('/'):
        next_path += '/'
    return redirect('/login/?' + urlencode({'next': next_path}))


def _landing_after_login(user):
    """Foydalanuvchi rolini hisobga olib to'g'ri kabinetga yo'naltirish.

    Superuser/admin ammo arizasi bo'lmagan foydalanuvchi ham o'qituvchi
    kabinetiga o'tadi, shuning uchun avval is_superuser tekshiriladi.
    """
    if getattr(user, 'is_superuser', False):
        return 'online_urgat:teacher_dashboard'

    status = teacher_application_status(user)
    if status == 'approved':
        return 'online_urgat:teacher_dashboard'
    if status == 'pending':
        return 'online_urgat:teacher_pending'
    return 'dashboard'


def register_view(request):
    if request.method == 'POST':
        form = UserCreationForm(request.POST)
        if form.is_valid():
            user = form.save()
            login(request, user)
            return redirect('online_urgat:teacher_register')
    else:
        form = UserCreationForm()
    return render(request, 'online_urgat/register.html', {'form': form})


def send_telegram_notification(teacher_app):
    bot_token = settings.TELEGRAM_BOT_TOKEN
    admin_chat_id = settings.ADMIN_TELEGRAM_ID

    if not bot_token or not admin_chat_id:
        return

    full_name = teacher_app.user.get_full_name() or teacher_app.user.username
    text = (
        f"Yangi o'qituvchi arizasi!\n\n"
        f"F.I.Sh: {full_name}\n"
        f"Tel: {teacher_app.phone}\n"
        f"Tajriba: {teacher_app.experience_years} yil\n"
        f"Ma'lumot: {teacher_app.bio}"
    )

    reply_markup = {
        "inline_keyboard": [
            [
                {"text": "✅ Tasdiqlash", "callback_data": f"approve_{teacher_app.id}"},
                {"text": "❌ Rad etish", "callback_data": f"reject_{teacher_app.id}"},
            ]
        ]
    }

    certificates = TeacherCertificate.objects.filter(teacher=teacher_app)

    try:
        if teacher_app.photo and hasattr(teacher_app.photo, 'path') and teacher_app.photo.path:
            photo_url = f"https://api.telegram.org/bot{bot_token}/sendPhoto"
            with open(teacher_app.photo.path, 'rb') as photo_file:
                payload = {
                    "chat_id": admin_chat_id,
                    "caption": text,
                    "reply_markup": json.dumps(reply_markup),
                }
                response = requests.post(photo_url, data=payload, files={"photo": photo_file}, timeout=20)
                logger.debug('Telegram sendPhoto (ariza %s): %s', teacher_app.id, response.status_code)
        else:
            msg_url = f"https://api.telegram.org/bot{bot_token}/sendMessage"
            payload = {
                "chat_id": admin_chat_id,
                "text": text,
                "reply_markup": json.dumps(reply_markup),
            }
            response = requests.post(msg_url, json=payload, timeout=20)
            logger.debug('Telegram sendMessage (ariza %s): %s', teacher_app.id, response.status_code)
    except Exception as exc:
        logger.warning('O\'qituvchi arizasini Telegramga yuborishda xatolik: %s', exc)

    if certificates.exists():
        for cert in certificates:
            try:
                file_path = cert.file.path
                with open(file_path, 'rb') as file_handle:
                    if file_path.lower().endswith(('jpg', 'jpeg', 'png', 'webp')):
                        doc_url = f"https://api.telegram.org/bot{bot_token}/sendPhoto"
                        requests.post(
                            doc_url,
                            data={"chat_id": admin_chat_id, "caption": "O'qituvchining sertifikati / diplomi"},
                            files={"photo": file_handle},
                            timeout=20,
                        )
                    else:
                        doc_url = f"https://api.telegram.org/bot{bot_token}/sendDocument"
                        requests.post(
                            doc_url,
                            data={"chat_id": admin_chat_id, "caption": "Sertifikat / Hujjat (Fayl)"},
                            files={"document": file_handle},
                            timeout=20,
                        )
            except Exception as exc:
                logger.warning('Sertifikatni yuborishda xatolik (%s): %s', cert.pk, exc)


# Eski nom (compatibility). Kabinet mantiqi bitta joyda — teacher_dashboard_view.
teacher_dashboard = teacher_dashboard_view


@login_required(login_url='/online-urgat/login/')
@teacher_required
def add_course(request):
    if request.method == 'POST':
        title = (request.POST.get('title') or '').strip()
        description = request.POST.get('description')
        price = request.POST.get('price', 0)

        if title:
            Course.objects.create(
                teacher=request.user,
                title=title,
                description=description,
                price=price,
            )
    return redirect('online_urgat:teacher_dashboard')


@login_required(login_url='/online-urgat/login/')
@teacher_required
def add_test(request):
    if request.method == 'POST':
        form = TestForm(request.POST, request.FILES)
        if form.is_valid():
            test = form.save(commit=False)
            test.teacher = request.user
            if test.mode == Test.MODE_SHARED:
                # Umumiy rejimda bitta fayl yetarli; savollar keyingi qadamda
                # (javob kaliti) yaratiladi.
                try:
                    build_shared_preview(test.shared_file, test)
                except ValueError as exc:
                    messages.error(request, str(exc))
                    return render(request, 'online_urgat/add_question.html', {'form': form, 'test': None})
            test.save()

            if test.mode == Test.MODE_SHARED:
                messages.success(request, 'Test yaratildi. Endi javob kalitini belgilang (masalan: 1-A, 2-B, 3-C).')
                return redirect('online_urgat:test_answer_key', test_id=test.id)

            question_count = request.POST.get('question_count', '0')
            try:
                total_questions = int(question_count)
            except ValueError:
                total_questions = 0

            if total_questions > 0:
                messages.success(request, 'Test yaratildi. Endi savollarni kiriting.')
                return redirect('online_urgat:add_question_bulk_to_test', test_id=test.id)

            messages.success(request, 'Test muvaffaqiyatli yaratildi.')
            return redirect('online_urgat:teacher_dashboard')

        messages.error(request, 'Test ma\'lumotlari to\'liq yoki format bo\'yicha xato kiritildi.')
    else:
        form = TestForm()

    return render(request, 'online_urgat/add_question.html', {'form': form, 'test': None})


@login_required(login_url='/online-urgat/login/')
@teacher_required
def add_question_to_test(request, test_id):
    test = get_object_or_404(Test, id=test_id, teacher=request.user)

    if request.method == 'POST':
        form = TestQuestionForm(request.POST, request.FILES)
        if form.is_valid():
            question = form.save(commit=False)
            question.test = test
            question.order = test.questions.count() + 1
            question.save()
            messages.success(request, 'Savol qo\'shildi.')
            return redirect('online_urgat:teacher_dashboard')
        messages.error(request, 'Savol ma\'lumotlari noto\'g\'ri kiritilgan.')
    else:
        form = TestQuestionForm(initial={'mode': TestQuestion.MODE_TEXT})

    return render(request, 'online_urgat/add_question.html', {'test': test, 'form': form})


@login_required(login_url='/online-urgat/login/')
@teacher_required
def add_question_bulk_to_test(request, test_id):
    test = get_object_or_404(Test, id=test_id, teacher=request.user)

    if request.method == 'POST':
        question_count = request.POST.get('question_count', '0')
        try:
            count = max(1, min(10, int(question_count) if question_count else 1))
        except ValueError:
            count = 1

        created = 0
        for i in range(count):
            question_text = (request.POST.get(f'question_text_{i}', '') or '').strip()
            option_a = (request.POST.get(f'option_a_{i}', '') or '').strip()
            option_b = (request.POST.get(f'option_b_{i}', '') or '').strip()
            option_c = (request.POST.get(f'option_c_{i}', '') or '').strip()
            option_d = (request.POST.get(f'option_d_{i}', '') or '').strip()
            correct_option = (request.POST.get(f'correct_option_{i}', '') or '').upper()
            image = request.FILES.get(f'image_{i}') or request.FILES.get(f'question_image_{i}')
            pdf_file = request.FILES.get(f'resource_pdf_{i}') or request.FILES.get(f'question_pdf_{i}')

            if not question_text:
                continue

            if not all([option_a, option_b, option_c, option_d]):
                continue

            if correct_option not in ['A', 'B', 'C', 'D']:
                continue

            TestQuestion.objects.create(
                test=test,
                question_text=question_text,
                image=image,
                resource_pdf=pdf_file,
                option_a=option_a,
                option_b=option_b,
                option_c=option_c,
                option_d=option_d,
                correct_option=correct_option,
                order=(test.questions.count() + 1),
            )
            created += 1

        if created:
            messages.success(request, f'{created} ta savol qo\'shildi.')
        else:
            messages.warning(request, 'Hech qanday savol qo\'shilmadi. Savol matni va barcha variantlarni to\'liq kiriting.')
        return redirect('online_urgat:teacher_dashboard')

    return render(request, 'online_urgat/add_question_bulk.html', {'test': test, 'question_count': 1})


@login_required(login_url='/online-urgat/login/')
@teacher_required
def add_question_file_to_test(request, test_id):
    """2-rejim: rasm/PDF yuklash orqali savol qo'shish.

    Har bir qatorda faqat fayl va to'g'ri javob harfi (A-D) belgilanadi —
    uzun variantlar yozish shart emas.
    """


    test = get_object_or_404(Test, id=test_id, teacher=request.user)

    if request.method == 'POST':
        try:
            count = max(1, min(10, int(request.POST.get('question_count') or 1)))
        except ValueError:
            count = 1

        created = 0
        errors = []
        for i in range(count):
            file = request.FILES.get(f'file_{i}')
            correct_option = (request.POST.get(f'correct_option_{i}') or '').upper()
            question_text = (request.POST.get(f'question_text_{i}') or '').strip()

            if not file and not question_text:
                continue
            if not file:
                errors.append(f'{i + 1}-savol: rasm yoki PDF fayl yuklanmadi.')
                continue
            if correct_option not in ['A', 'B', 'C', 'D']:
                errors.append(f'{i + 1}-savol: to\'g\'ri javob harfi (A-D) belgilanmadi.')
                continue
            try:
                validate_question_file(file)
            except Exception as exc:
                errors.append(f'{i + 1}-savol: {exc}')
                continue

            TestQuestion.objects.create(
                test=test,
                mode=TestQuestion.MODE_FILE,
                question_text=question_text,
                file=file,
                correct_option=correct_option,
                order=test.questions.count() + 1,
            )
            created += 1

        if created:
            messages.success(request, f'{created} ta fayl asosidagi savol qo\'shildi.')
        if errors:
            messages.warning(request, ' '.join(errors))
        if not created and not errors:
            messages.warning(request, 'Hech qanday savol qo\'shilmadi. Kamida bitta fayl yuklang.')
        if created:
            return redirect('online_urgat:teacher_dashboard')

    return render(request, 'online_urgat/add_question_file.html', {
        'test': test,
        'question_count': 3,
        'existing_questions': test.questions.all(),
    })


@login_required(login_url='/online-urgat/login/')
@teacher_required
def test_answer_key(request, test_id):
    """Umumiy PDF/rasm rejimi: bitta fayl + savollar javob kaliti (1-A, 2-B ...).

    O'qituvchi bitta umumiy faylni yuklaydi, savollar sonini kiritadi va har bir
    savol raqami uchun to'g'ri javob harfini belgilaydi. Savollar avtomatik
    TestQuestion (mode=shared) sifatida yaratiladi.
    """


    test = get_object_or_404(Test, id=test_id, teacher=request.user)

    submitted_key = {}
    submitted_count = test.questions.count() or 10
    submitted_key_text = test.answer_key_text()

    if request.method == 'POST':
        form = AnswerKeyForm(request.POST, request.FILES)
        submitted_count = request.POST.get('question_count') or ''
        submitted_key_text = request.POST.get('answer_key') or ''
        if hasattr(form, 'answer_key_map'):
            submitted_key = form.answer_key_map

        if not form.is_valid():
            for field, errors in form.errors.items():
                for error in errors:
                    messages.error(request, error)
        else:
            count = form.cleaned_data['question_count']
            answers = form.answer_key_map
            shared_file = form.cleaned_data.get('shared_file')
            file_error = None

            has_file = bool(shared_file or test.shared_file or test.resource_pdf)
            if not has_file:
                messages.error(request, 'Avval umumiy PDF yoki rasm faylini yuklang.')
            else:
                if shared_file:
                    try:
                        validate_question_file(shared_file)
                        build_shared_preview(shared_file, test)
                    except Exception as exc:  # ValidationError ham, ValueError ham
                        file_error = ' '.join(getattr(exc, 'messages', [str(exc)]))
                        messages.error(request, file_error)

            if has_file and file_error is None:
                if shared_file:
                    if test.shared_file:
                        test.shared_file.delete(save=False)
                    test.shared_file.save(shared_file.name, shared_file, save=False)

                test.mode = Test.MODE_SHARED
                test.save()

                with transaction.atomic():
                    existing = {q.order: q for q in test.questions.all()}
                    for number in range(1, count + 1):
                        question = existing.get(number)
                        if question is None:
                            question = TestQuestion(test=test, order=number)
                        question.mode = TestQuestion.MODE_SHARED
                        question.correct_option = answers[number]
                        question.question_text = f'{number}-savol'
                        question.save()

                    # Ortiqcha (oldingi) savollar kalitga kirmasa o'chiriladi
                    old = [q for q in test.questions.all() if q.order > count]
                    deleted = len(old)
                    for question in old:
                        question.delete()

                messages.success(
                    request,
                    f'Umumiy fayl saqlandi, {count} ta savol kaliti belgilandi.'
                    + (f' {deleted} ta eski bog\'lanish tozalandi.' if deleted else ''),
                )
                return redirect('online_urgat:edit_test', test_id=test.id)

        # Xato bo'lsa — kiritilgan qiymatlarni yo'qotmaymiz
        context = _answer_key_context(test)
        context.update({
            'form': form,
            'submitted_key': submitted_key,
            'submitted_count': submitted_count,
            'submitted_key_text': submitted_key_text,
        })
        return render(request, 'online_urgat/test_answer_key.html', context)

    context = _answer_key_context(test)
    context.update({
        'form': AnswerKeyForm(initial={'question_count': submitted_count, 'answer_key': submitted_key_text}),
        'submitted_key': {q.order: q.correct_option for q in test.questions.all() if q.correct_option},
        'submitted_count': submitted_count,
        'submitted_key_text': submitted_key_text,
    })
    return render(request, 'online_urgat/test_answer_key.html', context)


def _answer_key_context(test):
    existing_questions = list(test.questions.all())
    return {
        'test': test,
        'shared_file_url': test.display_file_url,
        'shared_file_is_pdf': test.display_file_is_pdf,
        'shared_file_is_image': test.display_file_is_image,
        'shared_preview_url': test.shared_preview_url,
        'answer_key_text': test.answer_key_text(),
        'option_letters': ['A', 'B', 'C', 'D'],
        'existing_questions': existing_questions,
        'max_questions': MAX_SHARED_QUESTIONS,
    }


DEFAULT_ICE_SERVERS = [
    {'urls': 'stun:stun.l.google.com:19302'},
    {'urls': 'stun:stun1.l.google.com:19302'},
    {'urls': 'stun:stun2.l.google.com:19302'},
    {'urls': 'stun:stun3.l.google.com:19302'},
    {'urls': 'stun:stun4.l.google.com:19302'},
]


def live_room_context(request, lesson):
    """live_join.html (live_room.html) uchun shablon konteksti."""
    user = request.user
    is_teacher = bool(user.is_authenticated and user.pk == lesson.teacher_id)
    teacher_name = lesson.teacher.get_full_name() or lesson.teacher.username
    teacher_application = getattr(lesson.teacher, 'teacherapplication', None)
    teacher_photo = teacher_application.photo.url if (teacher_application is not None and teacher_application.photo) else ''
    return {
        'lesson': lesson,
        'is_live': bool(lesson.is_live),
        'is_teacher': is_teacher,
        'display_name': user.get_full_name() or user.username,
        'display_initials': (user.get_full_name() or user.username or '?')[:1].upper(),
        'teacher_name': teacher_name,
        'teacher_initial': (teacher_name or '?')[:1].upper(),
        'teacher_photo': teacher_photo,
        'live_room_config': build_live_room_config(request, lesson),
    }


def build_live_room_config(request, lesson):
    """live_join.html ichidagi <script id="liveRoomConfig"> uchun ma'lumotlar."""
    user = request.user
    is_teacher = bool(user.is_authenticated and user.pk == lesson.teacher_id)
    display_name = user.get_full_name() or user.username
    teacher_application = getattr(lesson.teacher, 'teacherapplication', None)
    teacher_photo = ''
    if teacher_application is not None and teacher_application.photo:
        teacher_photo = teacher_application.photo.url

    return json.dumps({
        'lessonId': lesson.id,
        'lessonTitle': lesson.title,
        'roomName': f'live_lesson_{lesson.id}',
        'userId': user.pk,
        'userName': display_name,
        'role': 'teacher' if is_teacher else 'student',
        'teacherId': lesson.teacher_id,
        'teacherName': lesson.teacher.get_full_name() or lesson.teacher.username,
        'teacherPhoto': teacher_photo,
        'isLive': bool(lesson.is_live or is_teacher),
        'startedAt': (lesson.started_at or timezone.now()).isoformat() if (lesson.is_live or is_teacher) else (lesson.started_at.isoformat() if lesson.started_at else None),
        'isTeacher': is_teacher,
        'canControlMic': is_teacher,
        'canShareScreen': True,
        'isTeacherMutedByHost': False,
        'screenOwnerId': None,
        'wsPath': f'/ws/live/{lesson.id}/',
        'dashboardUrl': '/online-urgat/dashboard/',
        'homeUrl': '/dashboard/' if not is_teacher else '/',
        'leaveUrl': '/online-urgat/dashboard/' if is_teacher else '/dashboard/',
        # Yuklama rejimi: telefonlar uchun past sifat (360p/15fps), kompyuter
        # uchun o'rtacha (480p/24fps). Foydalanuvchi xohlasa JS tomonidan
        # `quality: 'high'` bilan kuchaytirilishi mumkin.
        'mediaQuality': {
            'mobile': {'width': 640, 'height': 360, 'frameRate': 15, 'maxBitrate': 250_000},
            'default': {'width': 854, 'height': 480, 'frameRate': 24, 'maxBitrate': 400_000},
            'screenMaxBitrate': 1_200_000,
            'screenFrameRate': 15,
        },
        # ICE serverlar settings.WEBRTC_ICE_SERVERS orqali sozlanadi (TURN ixtiyoriy).
        'iceServers': getattr(settings, 'WEBRTC_ICE_SERVERS', DEFAULT_ICE_SERVERS),
    }, ensure_ascii=False)


@login_required(login_url='/online-urgat/login/')
def join_live_lesson(request, lesson_id):
    try:
        lesson = LiveLesson.objects.select_related('teacher', 'course').get(id=lesson_id)
    except LiveLesson.DoesNotExist:
        messages.error(request, 'Bu dars topilmadi.')
        return redirect('dashboard' if not teacher_allowed(request.user) else 'online_urgat:teacher_dashboard')

    user = request.user
    is_teacher = bool(user.is_authenticated and user.pk == lesson.teacher_id)

    # Har qanday autentifikatsiya qilingan foydalanuvchi (o'quvchi yoki
    # tasdiqlangan o'qituvchi) darsga kirishi mumkin. FAQAT dars egasi darsni
    # avtomatik "jonli" qiladi — o'quvchi kirishi darsni boshlab yubormaydi.
    if not lesson.user_can_join(user):
        messages.error(request, 'Bu darsga qo\'shilish huquqi mavjud emas.')
        return redirect('dashboard' if not teacher_allowed(user) else 'online_urgat:teacher_dashboard')

    # Ustoz "Darsxona ochish" ni bosganda dars jonli bo'ladi va boshqa
    # foydalanuvchilar uni bosh sahifa / dashboard / o'qituvchilar ro'yxatida
    # ko'rib, qo'shila oladi.
    if is_teacher and not lesson.is_live:
        lesson.is_live = True
        lesson.started_at = lesson.started_at or timezone.now()
        lesson.save(update_fields=['is_live', 'started_at'])
    elif lesson.is_live and not lesson.started_at:
        lesson.started_at = timezone.now()
        lesson.save(update_fields=['started_at'])

    if not is_teacher and not lesson.is_live:
        messages.info(request, 'Dars hali boshlanmagan. O‘qituvchi darsni boshlagach, darsxona ochiladi.')
        return redirect('dashboard' if not teacher_allowed(user) else 'online_urgat:teacher_dashboard')

    return render(request, 'online_urgat/live_join.html', live_room_context(request, lesson))


@login_required(login_url='/online-urgat/login/')
@teacher_required
def start_live_lesson(request, lesson_id):
    try:
        lesson = LiveLesson.objects.get(id=lesson_id, teacher=request.user)
    except LiveLesson.DoesNotExist:
        messages.error(request, 'Dars topilmadi yoki sizga tegishli emas.')
        return redirect('online_urgat:teacher_dashboard')

    lesson.is_live = True
    lesson.started_at = timezone.now()
    lesson.save(update_fields=['is_live', 'started_at'])

    messages.success(request, 'Jonli dars muvaffaqiyatli ishga tushdi.')
    return redirect('online_urgat:join_live_lesson', lesson_id=lesson.id)


@login_required(login_url='/online-urgat/login/')
@teacher_required
def stop_live_lesson(request, lesson_id):
    try:
        lesson = LiveLesson.objects.get(id=lesson_id, teacher=request.user)
    except LiveLesson.DoesNotExist:
        messages.error(request, 'Dars topilmadi yoki sizga tegishli emas.')
        return redirect('online_urgat:teacher_dashboard')

    lesson.is_live = False
    lesson.started_at = None
    lesson.save(update_fields=['is_live', 'started_at'])
    messages.success(request, 'Jonli dars yakunlandi.')
    return redirect('online_urgat:teacher_dashboard')


@login_required(login_url='/online-urgat/login/')
@teacher_required
def edit_test(request, test_id):
    test = get_object_or_404(Test, id=test_id, teacher=request.user)
    questions = test.questions.all()

    if request.method == 'POST':
        form = TestForm(request.POST, request.FILES, instance=test)
        if form.is_valid():
            form.save()
            messages.success(request, 'Test ma\'lumotlari yangilandi.')
            return redirect('online_urgat:teacher_dashboard')
        messages.error(request, 'Test ma\'lumotlari to\'g\'ri kiritilmadi.')
    else:
        form = TestForm(instance=test)

    return render(request, 'online_urgat/edit_test.html', {'form': form, 'test': test, 'questions': questions})


@login_required(login_url='/online-urgat/login/')
@teacher_required
def edit_question(request, test_id, question_id):
    test = get_object_or_404(Test, id=test_id, teacher=request.user)
    question = get_object_or_404(TestQuestion, id=question_id, test=test)

    if request.method == 'POST':
        form = TestQuestionForm(request.POST, request.FILES, instance=question)
        if form.is_valid():
            form.save()
            messages.success(request, 'Savol yangilandi.')
            return redirect('online_urgat:edit_test', test_id=test.id)
        messages.error(request, 'Savol ma\'lumotlari to\'g\'ri kiritilmadi.')
    else:
        form = TestQuestionForm(instance=question)

    return render(request, 'online_urgat/edit_question.html', {'form': form, 'test': test, 'question': question})


@login_required(login_url='/online-urgat/login/')
@teacher_required
def delete_question(request, test_id, question_id):
    test = get_object_or_404(Test, id=test_id, teacher=request.user)
    question = get_object_or_404(TestQuestion, id=question_id, test=test)

    if request.method == 'POST':
        question.delete()
        messages.success(request, 'Savol o\'chirildi.')

    return redirect('online_urgat:edit_test', test_id=test.id)


@login_required(login_url='/online-urgat/login/')
@teacher_required
def delete_test(request, test_id):
    test = get_object_or_404(Test, id=test_id, teacher=request.user)

    if request.method == 'POST':
        test.delete()
        messages.success(request, 'Test o\'chirildi.')

    return redirect('online_urgat:teacher_dashboard')


@login_required(login_url='/online-urgat/login/')
def teacher_pending_view(request):
    application = get_teacher_application(request.user)
    if application and application.is_approved:
        return redirect('online_urgat:teacher_dashboard')
    return render(request, 'online_urgat/teacher_pending.html', {'application': application})
