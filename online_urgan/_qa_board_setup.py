"""Vaqtinchalik QA: doska uchun ustoz + o'quvchi hisoblarini yaratadi.

Bu fayl tekshiruvdan keyin o'chiriladi; foydalanuvchining haqiqiy
ma'lumotlari (ustoz, dars) o'zgartirilmaydi.
"""
import os

import django

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'core.settings')
django.setup()

from django.contrib.auth.models import User  # noqa: E402

from online_urgat.models import LiveLesson  # noqa: E402

PW = 'QaBoard!2345'

teacher, _ = User.objects.get_or_create(username='qa_board_t')
teacher.set_password(PW)
teacher.save()

student, _ = User.objects.get_or_create(username='qa_board_s')
student.set_password(PW)
student.save()

lesson = LiveLesson.objects.create(
    teacher=teacher,
    title='QA doska (vaqtinchalik)',
    is_live=True,
)
print('TEACHER_ID', teacher.id, 'STUDENT_ID', student.id, 'LESSON_ID', lesson.id)
