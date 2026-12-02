select set_config('storage.allow_delete_query', 'true', false);
delete from storage.objects where bucket_id = 'proofs' and owner_id in
  (select id::text from auth.users where email like 'kmz-test-%@example.com');
delete from public.fuses where user_id in (select id from auth.users where email like 'kmz-test-%@example.com');
update public.profiles set nerve = 100, streak = 0, best_streak = 0
 where id in (select id from auth.users where email like 'kmz-test-%@example.com');
select count(*) as reset_profiles from public.profiles where id in (select id from auth.users where email like 'kmz-test-%@example.com');
