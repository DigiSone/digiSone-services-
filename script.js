document.addEventListener('DOMContentLoaded', () => {
    // Scroll Reveal
    window.addEventListener('scroll', () => {
        document.querySelectorAll('.reveal').forEach(el => {
            if (el.getBoundingClientRect().top < window.innerHeight - 50) el.classList.add('is-visible');
        });
    });
    // Trigger on load
    document.querySelectorAll('.reveal').forEach(el => {
        if (el.getBoundingClientRect().top < window.innerHeight - 50) el.classList.add('is-visible');
    });

    // FAQ Accordion
    document.querySelectorAll('.faq-question').forEach(q => {
        q.addEventListener('click', () => q.parentElement.classList.toggle('active'));
    });
});

function toggleMenu() {
    document.querySelector('.mobile-menu').classList.toggle('active');
}


// DigiSone contact form: submit enquiries to the server.
document.addEventListener('DOMContentLoaded', () => {
    const form = document.getElementById('contactForm');
    const status = document.getElementById('contactFormStatus');

    if (!form || !status) return;

    form.addEventListener('submit', async (event) => {
        event.preventDefault();

        if (!form.reportValidity()) return;

        const button = form.querySelector('button[type="submit"]');
        const originalButtonText = button ? button.innerHTML : '';

        if (button) {
            button.disabled = true;
            button.textContent = 'Sending...';
        }

        status.textContent = 'Submitting your enquiry...';

        const formData = new FormData(form);
        const payload = {
            name: String(formData.get('name') || '').trim(),
            email: String(formData.get('email') || '').trim(),
            service: String(formData.get('service') || '').trim(),
            message: String(formData.get('message') || '').trim(),
            website: String(formData.get('website') || '').trim()
        };

        try {
            const response = await fetch('/api/leads', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload)
            });

            const result = await response.json().catch(() => ({}));

            if (!response.ok || !result.success) {
                throw new Error(
                    result.error || 'Unable to submit your enquiry. Please try again.'
                );
            }

            form.reset();

            status.textContent = result.reference
                ? 'Your enquiry has been received. Reference: ' + result.reference
                : 'Your enquiry has been received successfully.';

        } catch (error) {
            status.textContent = error.message ||
                'Something went wrong. Please try again.';
        } finally {
            if (button) {
                button.disabled = false;
                button.innerHTML = originalButtonText;
            }
        }
    });
});
